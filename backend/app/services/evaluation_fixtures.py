"""Strict replay for the supported chat integration schema."""

from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.db import models
from app.services.draft_graph import graph_hash
from app.services.integrations import MAX_MESSAGE_CHARS

CHAT_INTEGRATIONS = frozenset({"slack", "discord"})
CHAT_SCHEMA = "chat_message_v1"


class FixtureRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    case_ordinal: int = Field(ge=1, le=100)
    input_hash: str = Field(pattern=r"^[a-f0-9]{64}$")
    ordinal: int = Field(ge=1, le=32)
    node_id: str = Field(min_length=1, max_length=128)
    tool: Literal["slack", "discord"]
    schema_version: Literal["chat_message_v1"]
    message: str = Field(max_length=MAX_MESSAGE_CHARS)
    response_status: int = Field(ge=100, le=599)


def create_set(
    db: Session, *, workflow_id: UUID, user_id: UUID, records: list[FixtureRecord],
) -> models.EvaluationFixtureSet:
    workflow = db.query(models.Workflow).filter_by(id=workflow_id, user_id=user_id).first()
    if workflow is None:
        raise HTTPException(404, "Workflow not found")
    ordered = sorted(records, key=lambda record: (record.case_ordinal, record.ordinal))
    counts: dict[int, tuple[int, str]] = {}
    frozen = []
    for record in ordered:
        count, input_hash = counts.get(record.case_ordinal, (0, record.input_hash))
        if record.ordinal != count + 1 or record.input_hash != input_hash:
            raise HTTPException(422, {"code": "invalid_fixture_sequence"})
        counts[record.case_ordinal] = (record.ordinal, input_hash)
        data = record.model_dump(exclude={"message"})
        data["argument_hash"] = graph_hash({"message": record.message})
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
    ).first()
    if row is None:
        raise HTTPException(404, "Fixture set not found")
    return row


class FixtureMismatch(Exception):
    pass


class FixtureReplay:
    def __init__(self, records: list[dict], ordinal: int, text: str):
        self._calls = [row for row in records if row["case_ordinal"] == ordinal]
        self._next = 0
        self._input_hash = graph_hash({"input": text})
        self._mismatch = False

    def __call__(self, node_id: str, tool: str, schema_version: str, message: str) -> str:
        expected = {
            "input_hash": self._input_hash, "node_id": node_id, "tool": tool,
            "schema_version": schema_version, "argument_hash": graph_hash({"message": message}),
        }
        row = self._calls[self._next] if self._next < len(self._calls) else {}
        if self._mismatch or any(row.get(key) != value for key, value in expected.items()):
            self._mismatch = True
            raise FixtureMismatch()
        self._next += 1
        return f"{tool.title()} {row['response_status']}"

    def require_complete(self) -> None:
        if self._mismatch or self._next != len(self._calls):
            raise FixtureMismatch()
