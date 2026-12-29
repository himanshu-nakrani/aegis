"""Strict, offline replay for versioned tool result schemas."""

import json
from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, JsonValue
from sqlalchemy.orm import Session

from app.db import models
from app.services.draft_graph import graph_hash
from app.services.integrations import MAX_EMAIL_BODY, MAX_MESSAGE_CHARS, MAX_PG_ROWS

ARMS = ("base", "candidate")
MAX_CALLS_PER_CASE = 32
CHAT_SCHEMA = "chat_message_v1"
EMAIL_SCHEMA = "email_message_v1"
POSTGRES_SCHEMA = "postgres_rows_v1"
HTTP_SCHEMA = "http_response_v1"
APPROVAL_SCHEMA = "human_approval_v1"
INTEGRATION_SCHEMAS = {
    "slack": CHAT_SCHEMA, "discord": CHAT_SCHEMA, "email": EMAIL_SCHEMA, "postgres": POSTGRES_SCHEMA,
}


class FixtureCall(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    case_ordinal: int = Field(ge=1, le=100)
    input_hash: str = Field(pattern=r"^[a-f0-9]{64}$")
    ordinal: int = Field(ge=1, le=MAX_CALLS_PER_CASE)
    node_id: str = Field(min_length=1, max_length=128)
    # A repair often changes what a step sends, so each version can have its own
    # recording. Unset means both versions make the same request.
    arm: Literal["base", "candidate"] | None = None

    def arguments(self) -> dict:
        raise NotImplementedError

    def result(self) -> dict:
        raise NotImplementedError


class ChatFixture(FixtureCall):
    tool: Literal["slack", "discord"]
    schema_version: Literal["chat_message_v1"]
    message: str = Field(max_length=MAX_MESSAGE_CHARS)
    response_status: int = Field(ge=100, le=599)

    def arguments(self) -> dict:
        return {"message": self.message}

    def result(self) -> dict:
        return {"response_status": self.response_status}


class EmailFixture(FixtureCall):
    tool: Literal["email"]
    schema_version: Literal["email_message_v1"]
    subject: str = Field(max_length=1000)
    body: str = Field(max_length=MAX_EMAIL_BODY)
    delivery: Literal["queued", "sent"]
    recipient_alias: str | None = Field(default=None, max_length=100, pattern=r"^[\w .@+-]+$")

    def arguments(self) -> dict:
        return {"subject": self.subject, "body": self.body}

    def result(self) -> dict:
        if self.delivery == "queued":
            return {"output": "Email queued (SMTP not configured)"}
        return {"output": f"Email sent to {self.recipient_alias or 'fixture-recipient.invalid'}"}


class PostgresFixture(FixtureCall):
    tool: Literal["postgres"]
    schema_version: Literal["postgres_rows_v1"]
    query: str = Field(min_length=1, max_length=16_000)
    binds: dict[str, str] = Field(max_length=64)
    rows: list[dict[str, JsonValue]] = Field(max_length=MAX_PG_ROWS)

    def arguments(self) -> dict:
        return {"query": self.query, "binds": self.binds}

    def result(self) -> dict:
        return {"output": json.dumps({"rows": self.rows, "count": len(self.rows)}, ensure_ascii=False, allow_nan=False)}


class HttpFixture(FixtureCall):
    tool: Literal["http"]
    schema_version: Literal["http_response_v1"]
    method: Literal["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
    url: str = Field(min_length=1, max_length=8192)
    headers: dict[str, str] = Field(default_factory=dict, max_length=64)
    body: str | None = Field(default=None, max_length=50_000)
    response_status: int = Field(ge=100, le=599)
    response_body: str = Field(max_length=50_000)

    def arguments(self) -> dict:
        return dict(method=self.method, url=self.url, headers=self.headers, body=self.body or None)

    def result(self) -> dict:
        return {"output": f"HTTP {self.response_status}\n{self.response_body}"}


class ApprovalFixture(FixtureCall):
    tool: Literal["human_approval"]
    schema_version: Literal["human_approval_v1"]
    review: str = Field(max_length=16_000)
    approved: bool

    def arguments(self) -> dict:
        return {"review": self.review}

    def result(self) -> dict:
        return {"approved": self.approved}


FixtureRecord = Annotated[
    ChatFixture | EmailFixture | PostgresFixture | HttpFixture | ApprovalFixture,
    Field(discriminator="tool"),
]


def create_set(
    db: Session, *, workflow_id: UUID, user_id: UUID, records: list[FixtureRecord],
) -> models.EvaluationFixtureSet:
    workflow = db.query(models.Workflow).filter_by(id=workflow_id, user_id=user_id).first()
    if workflow is None:
        raise HTTPException(404, "Workflow not found")
    ordered = sorted(records, key=lambda record: (record.case_ordinal, record.ordinal))
    counts: dict[tuple[int, str], int] = {}
    input_hashes: dict[int, str] = {}
    frozen = []
    for record in ordered:
        if input_hashes.setdefault(record.case_ordinal, record.input_hash) != record.input_hash:
            raise HTTPException(422, {"code": "invalid_fixture_sequence"})
        for arm in (record.arm,) if record.arm else ARMS:
            if record.ordinal != counts.get((record.case_ordinal, arm), 0) + 1:
                raise HTTPException(422, {"code": "invalid_fixture_sequence"})
            counts[record.case_ordinal, arm] = record.ordinal
        result = record.result()
        if len(json.dumps(result, ensure_ascii=False)) > 200_000:
            raise HTTPException(422, {"code": "fixture_result_limit"})
        data = record.model_dump(include={"case_ordinal", "input_hash", "ordinal", "node_id", "tool", "schema_version"})
        data.update(result, argument_hash=graph_hash(record.arguments()))
        if record.arm:
            data["arm"] = record.arm
        frozen.append(data)
    row = models.EvaluationFixtureSet(
        user_id=user_id, workflow_id=workflow_id, content_hash=graph_hash({"records": frozen}),
        records_json=frozen,
    )
    db.add(row)
    db.flush()
    return row


def get_set(db: Session, *, fixture_set_id: UUID, workflow_id: UUID, user_id: UUID):
    row = db.query(models.EvaluationFixtureSet).filter_by(
        id=fixture_set_id, workflow_id=workflow_id, user_id=user_id,
    ).populate_existing().first()
    if row is None:
        raise HTTPException(404, "Fixture set not found")
    # A set can be empty from the start, when no case reaches a recorded step. Erasure keeps the original hash.
    if not row.records_json and row.content_hash != graph_hash({"records": []}):
        raise HTTPException(409, {"code": "fixture_content_erased"})
    return row


class FixtureMismatch(Exception):
    pass


def _step_output(tool: str, schema_version: str, result: dict) -> str | bool:
    if schema_version == CHAT_SCHEMA:
        return f"{tool.title()} {result['response_status']}"
    if schema_version == APPROVAL_SCHEMA:
        return result["approved"]
    return result["output"]


class FixtureReplay:
    def __init__(self, records: list[dict], ordinal: int, text: str, arm: str | None = None):
        self._calls = [
            row for row in records if row["case_ordinal"] == ordinal and row.get("arm") in (None, arm)
        ]
        self.mismatched_node: str | None = None
        self._next = 0
        self._input_hash = graph_hash({"input": text})
        self._mismatch = False

    def __call__(self, node_id: str, tool: str, schema_version: str, arguments: dict) -> str | bool:
        expected = {
            "input_hash": self._input_hash, "node_id": node_id, "tool": tool,
            "schema_version": schema_version, "argument_hash": graph_hash(arguments),
        }
        row = self._calls[self._next] if self._next < len(self._calls) else {}
        if self._mismatch or any(row.get(key) != value for key, value in expected.items()):
            self._mismatch = True
            self.mismatched_node = self.mismatched_node or node_id
            raise FixtureMismatch()
        self._next += 1
        return _step_output(tool, schema_version, row)

    def require_complete(self) -> None:
        if self._mismatch or self._next != len(self._calls):
            raise FixtureMismatch()


PLACEHOLDER_RESULTS: dict[str, dict] = {
    CHAT_SCHEMA: {"response_status": 200},
    EMAIL_SCHEMA: {"output": "Email sent to fixture-recipient.invalid"},
    POSTGRES_SCHEMA: {"output": json.dumps({"rows": [], "count": 0})},
    HTTP_SCHEMA: {"output": "HTTP 200\n"},
    APPROVAL_SCHEMA: {"approved": True},
}


class FixtureCapture:
    """Collect the requests a case makes, offline, so a person can answer them.

    It stands where FixtureReplay stands, so no step can reach a live service.
    Placeholder answers only let the run continue; they are never evidence.
    """

    def __init__(self, records: list[FixtureRecord], ordinal: int, text: str, arm: str):
        self._answers = {
            (record.ordinal, record.node_id, record.tool, graph_hash(record.arguments())): record.result()
            for record in records if record.case_ordinal == ordinal and record.arm in (None, arm)
        }
        self._identity = {"case_ordinal": ordinal, "input_hash": graph_hash({"input": text}), "arm": arm}
        self.calls: list[dict] = []

    def __call__(self, node_id: str, tool: str, schema_version: str, arguments: dict) -> str | bool:
        ordinal = len(self.calls) + 1
        if ordinal > MAX_CALLS_PER_CASE:
            raise FixtureMismatch()
        self.calls.append({
            **self._identity, "ordinal": ordinal, "node_id": node_id, "tool": tool,
            "schema_version": schema_version, "request": arguments,
        })
        # An answer belongs to one exact request. If the request changed, the person must answer again.
        answer = self._answers.get(
            (ordinal, node_id, tool, graph_hash(arguments)), PLACEHOLDER_RESULTS[schema_version],
        )
        return _step_output(tool, schema_version, answer)

    def require_complete(self) -> None:
        pass
