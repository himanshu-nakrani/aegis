"""Human-directed run repair with durable review, evidence, and draft adoption.

Repair never publishes a workflow, rotates an invoke key, or mutates a shared
prompt. Manual context and supported patches remain fail-closed; durable jobs
execute only frozen, consented evidence, and adoption still leaves publication
to the quality-gated release path.
"""

from __future__ import annotations

import copy
import functools
import hashlib
import importlib
import json
import logging
import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any, Callable
from uuid import UUID, uuid4

from copy import deepcopy
from dataclasses import dataclass
from threading import Lock
from time import monotonic

from fastapi import HTTPException
from sqlalchemy import func, update
from sqlalchemy.orm import Session, joinedload

from app.config import settings
from app.db import models
from app.db.database import SessionLocal
from app.db.models import (
    RunRepair,
    RunRepairContext,
    RunRepairOperation,
    RunRepairProposal,
    RunRepairValidation,
)
from app.schemas import repair as repair_schema
from app.services import assist as assist_service
from app.services.credentials import get_user_credential
from app.services.draft_graph import (
    DraftConflict,
    adopt_draft,
    append_repair_candidate,
    authoring_version,
    graph_hash,
)
from app.services.evaluation_fixtures import (
    INTEGRATION_SCHEMAS, FixtureCapture, FixtureMismatch, FixtureRecord, FixtureReplay, get_set,
)
from app.services.graph_validation import GraphValidationError, validate_workflow_graph
from app.services.knowledge_revisions import KnowledgeAccessDenied, assert_revision_allowed
from app.services.llm_providers.registry import PROVIDERS
from app.services.node_handlers import WorkflowInputError
from app.services.paired_evidence import (
    ComparisonMode, Evaluator, ExactBudget, POLICY, collect_cases, freeze_exact_cases,
    reduce_exact_pairs, score_pair,
)
from app.services.repair_review import context_inventory, resolve_evidence_prompts, review_graph
from app.services.workflow_capabilities import validate_mcp_tool_bindings

logger = logging.getLogger("aegis.run_repair")

TERMINAL_RUN_STATES = frozenset({"completed", "failed", "cancelled"})
ACTIVE_REPAIR_STATES = frozenset(
    {"diagnosis_queued", "diagnosing", "validation_queued", "validating", "cancelling"}
)
CONTEXT_MAX_BYTES = 65_536
GRAPH_MAX_BYTES = 4 * 1024 * 1024
CONTENT_RETENTION = timedelta(days=30)
METADATA_RETENTION = timedelta(days=90)


class RepairError(Exception):
    """Sanitized, structured failure safe to return to the owner."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        retryable: bool = False,
        field_errors: list[dict] | None = None,
        **detail: Any,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
        self.field_errors = field_errors
        self.detail = detail

    def body(self) -> dict[str, Any]:
        return {
            "detail": {
                "code": self.code,
                "message": self.message,
                **self.detail,
                "field_errors": self.field_errors,
                "retryable": self.retryable,
            }
        }


def _json_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str).encode("utf-8")


def content_hash(value: Any) -> str:
    return "sha256:" + hashlib.sha256(_json_bytes(value)).hexdigest()


def payload_hash(value: Any) -> str:
    return hashlib.sha256(_json_bytes(value)).hexdigest()


def utcnow() -> datetime:
    return datetime.now(timezone.utc)

def _as_utc(value: datetime) -> datetime:
    # SQLite restores a UTC timestamp as naive; Postgres preserves its zone.
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value

def repair_etag(repair: RunRepair) -> str:
    return f'"repair:{repair.id}:{repair.revision}"'


def require_precondition(repair: RunRepair, if_match: str | None) -> None:
    if not if_match:
        raise RepairError(
            428, "precondition_required", "If-Match is required for this repair mutation.",
            repair_id=str(repair.id), current_revision=repair.revision,
        )
    if if_match.strip() != repair_etag(repair):
        raise RepairError(
            409, "repair_changed", "The repair changed. Refresh before retrying with a new key.",
            repair_id=str(repair.id), current_revision=repair.revision,
        )


def idempotency_replay(
    db: Session,
    *,
    user_id: UUID,
    operation: str,
    key: str,
    payload: Any,
) -> RunRepairOperation | None:
    if not key or not key.strip() or len(key) > 128:
        raise RepairError(422, "invalid_idempotency_key", "A non-empty Idempotency-Key of at most 128 characters is required.")
    row = (
        db.query(RunRepairOperation)
        .filter(
            RunRepairOperation.user_id == user_id,
            RunRepairOperation.operation == operation,
            RunRepairOperation.idempotency_key == key,
        )
        .first()
    )
    if row is None:
        return None
    if row.payload_hash != payload_hash(payload):
        raise RepairError(409, "idempotency_payload_mismatch", "This idempotency key was used with a different payload.")
    return row


def operation_receipt(
    db: Session,
    *,
    user_id: UUID,
    repair_id: UUID | None,
    operation: str,
    key: str,
    payload: Any,
    result: dict[str, Any],
    http_status: int,
) -> RunRepairOperation:
    return RunRepairOperation(
        user_id=user_id,
        repair_id=repair_id,
        operation=operation,
        idempotency_key=key,
        payload_hash=payload_hash(payload),
        result_resource_ids_json=result,
        http_status=http_status,
        expires_at=utcnow() + METADATA_RETENTION,
    )

def durable_operation(operation: str, http_status: int, body_builder: Callable[..., dict[str, Any]] | None = None):
    """Commit a mutation and its idempotency response in one transaction."""
    def decorate(function):
        @functools.wraps(function)
        def wrapped(*args, **kwargs):
            internal = kwargs.pop("_internal", False)
            if internal:
                return function(*args, **kwargs)
            key = kwargs.pop("key", None)
            if key is None:
                raise RepairError(422, "invalid_idempotency_key", "Idempotency-Key is required.")
            db = kwargs.get("db") if "db" in kwargs else args[0]
            user_id = kwargs["user_id"]
            payload = kwargs["payload"]
            repair = kwargs.get("repair")
            result = function(*args, **kwargs)
            response = body_builder(result) if body_builder else result
            if not isinstance(response, dict):
                raise RuntimeError("Repair durable operation response must be a dict")
            receipt = operation_receipt(
                db, user_id=user_id, repair_id=repair.id if repair else None,
                operation=operation, key=key,
                payload=payload.model_dump(mode="json") if hasattr(payload, "model_dump") else payload,
                result={"response": response}, http_status=http_status,
            )
            db.add(receipt)
            db.commit()
            if hasattr(result, "id"):
                db.refresh(result)
            if kwargs.get("return_response"):
                return response
            return result
        return wrapped
    return decorate


def _advance_repair(db: Session, repair: RunRepair, **values: Any) -> None:
    next_revision = repair.revision + 1
    expected_base_version_id = values.pop("expected_base_version_id", None)
    conditions = [RunRepair.id == repair.id, RunRepair.revision == repair.revision]
    if expected_base_version_id is not None:
        conditions.append(RunRepair.base_version_id == expected_base_version_id)
    changed = db.execute(
        update(RunRepair).where(*conditions)
        .values(revision=next_revision, updated_at=utcnow(), **values)
    ).rowcount
    if changed != 1:
        db.rollback()
        raise RepairError(409, "repair_changed", "The repair changed concurrently; refresh and retry.")
    repair.revision = next_revision
    for key, value in values.items():
        setattr(repair, key, value)


def get_owned_repair(db: Session, repair_id: UUID, user_id: UUID) -> RunRepair:
    repair = (
        db.query(RunRepair)
        .filter(RunRepair.id == repair_id, RunRepair.user_id == user_id)
        .first()
    )
    if repair is None:
        raise RepairError(404, "repair_not_found", "Repair not found.")
    return repair


def get_owned_workflow(db: Session, workflow_id: UUID, user_id: UUID) -> models.Workflow:
    workflow = (
        db.query(models.Workflow)
        .filter(models.Workflow.id == workflow_id, models.Workflow.user_id == user_id)
        .first()
    )
    if workflow is None:
        raise RepairError(404, "resource_not_found", "Workflow not found.")
    return workflow


def get_owned_run(db: Session, run_id: UUID, user_id: UUID) -> models.WorkflowRun:
    run = (
        db.query(models.WorkflowRun)
        .join(models.WorkflowVersion, models.WorkflowRun.workflow_version_id == models.WorkflowVersion.id)
        .join(models.Workflow, models.WorkflowVersion.workflow_id == models.Workflow.id)
        .options(joinedload(models.WorkflowRun.version), joinedload(models.WorkflowRun.node_results))
        .filter(models.WorkflowRun.id == run_id, models.Workflow.user_id == user_id)
        .first()
    )
    if run is None:
        raise RepairError(404, "run_not_found", "Source run not found.")
    return run


ArmRunner = Callable[..., str]

READ_ONLY_NODE_TYPES = frozenset({
    "trigger", "end", "note", "join", "transform", "json_parse",
    "input_schema", "set_fields", "filter", "if", "switch", "memory_retrieve",
})
MODEL_NODE_TYPES = frozenset({"agent", "router", "classifier"})
# Experiment analysis is absent on purpose: it has no model budget.
MODEL_CHECK_PURPOSES = frozenset({"repair_validation", "release_check"})
MODEL_TOKEN_LIMIT = 100_000
CAPTURE_TIMEOUT_SECONDS = 120


class ExecutionDeferred(Exception):
    """The default runner does not invent outputs."""


def _has_model_nodes(graph: dict) -> bool:
    return any((node.get("data") or {}).get("nodeType") in MODEL_NODE_TYPES for node in graph.get("nodes", []))


def _step_block(node: dict, nodes: dict[str, dict], *, fixtures: bool, allow_models: bool) -> str | None:
    """Why a check cannot run this step, or None when it is safe to run."""
    data = node.get("data") or {}
    kind = data.get("nodeType")

    def agent_tool_block(ref: dict) -> str | None:
        if not isinstance(ref, dict) or ref.get("kind") != "node" or ref.get("requireApproval"):
            return "unsupported_agent_tool"
        tool = nodes.get(ref.get("nodeId"), {})
        tool_type = tool.get("toolType", "calculator")
        if tool.get("nodeType") != "tool" or tool_type not in {"calculator", "http"}:
            return "unsupported_agent_tool"
        return "needs_recording" if tool_type == "http" and not fixtures else None

    if kind in READ_ONLY_NODE_TYPES:
        return None
    if kind in MODEL_NODE_TYPES:
        provider = str(data.get("provider") or data.get("modelProvider") or "google").strip().lower()
        model = str(data.get("model") or settings.gemini_model).strip()
        if (
            not allow_models or provider not in {"google", "gemini"}
            or not re.fullmatch(r"gemini-(?:2\.0|2\.5)-flash(?:-[a-z0-9-]+)?", model)
            or data.get("apiBase") or data.get("api_base")
        ):
            return "unsupported_model"
        if data.get("tools"):
            if kind != "agent":
                return "unsupported_agent_tool"
            blocks = {agent_tool_block(ref) for ref in data["tools"]} - {None}
            return "unsupported_agent_tool" if "unsupported_agent_tool" in blocks else next(iter(blocks), None)
        return None
    if kind == "tool" and data.get("toolType", "calculator") == "calculator":
        return None
    if kind == "memory_store":
        return None if data.get("memoryPersistent") is False else "persistent_memory"
    if (
        kind == "human_approval" or (kind == "tool" and data.get("toolType") == "http")
        or (kind == "integration" and str(data.get("integrationType") or "slack").lower() in INTEGRATION_SCHEMAS)
    ):
        return None if fixtures else "needs_recording"
    if kind == "kb_retrieve":
        inline = data.get("kbSource", "inline") == "inline" and data.get("kbMethod", "bm25") in {"bm25", "keyword"}
        return None if inline else "unsupported_knowledge"
    return "unsupported_step"


def _blocked_nodes(graph: dict, *, fixtures: bool = False, allow_models: bool = True) -> list[str]:
    nodes = {node["id"]: node.get("data") or {} for node in graph.get("nodes", [])}
    return [
        node["id"] for node in graph.get("nodes", [])
        if _step_block(node, nodes, fixtures=fixtures, allow_models=allow_models)
    ]


BLOCK_GUIDANCE = {
    "needs_recording": "Supply a recorded response for this step, then run the check again.",
    "unsupported_model": (
        "Checks run only Gemini 2.0 Flash and 2.5 Flash models on the default endpoint. "
        "Switch this step to one of them."
    ),
    "unsupported_agent_tool": (
        "In a check, an agent can use only calculator and HTTP request tools that need no approval. "
        "Remove its other tools."
    ),
    "persistent_memory": "This step writes memory that later runs read. Turn off persistence for it.",
    "unsupported_knowledge": "Checks support only inline documents with keyword search. Switch this step to that source.",
    "unsupported_step": "This step type can't run in a check. Remove it or replace it with a supported step.",
}


def blocked_steps(versions: dict[str, models.WorkflowVersion], *, fixtures: bool) -> list[dict]:
    steps = []
    for arm, version in versions.items():
        nodes = {node["id"]: node.get("data") or {} for node in version.graph_json.get("nodes", [])}
        for node in version.graph_json.get("nodes", []):
            if reason := _step_block(node, nodes, fixtures=fixtures, allow_models=True):
                data = nodes[node["id"]]
                steps.append({
                    "arm": arm, "version_number": version.version_number, "node_id": node["id"],
                    "label": data.get("label") or node["id"], "node_type": data.get("nodeType"),
                    "reason": reason, "message": BLOCK_GUIDANCE[reason],
                })
    return steps


def check_requirements(versions: dict[str, models.WorkflowVersion]) -> dict:
    """What a person must fix or supply before these versions can be checked."""
    recorded = {}
    for step in blocked_steps(versions, fixtures=False):
        # An agent's HTTP tool is its own node, so list that node instead of the agent.
        if step["reason"] == "needs_recording" and step["node_type"] not in MODEL_NODE_TYPES:
            recorded[step["node_id"]] = {key: step[key] for key in ("node_id", "label", "node_type")}
    uses_models = any(_has_model_nodes(version.graph_json) for version in versions.values())
    return {
        "blocked_steps": blocked_steps(versions, fixtures=True),
        "recorded_steps": list(recorded.values()),
        "uses_models": uses_models, "max_total_tokens": MODEL_TOKEN_LIMIT if uses_models else 0,
    }


class ModelBudgetExceeded(Exception):
    pass


class ModelValidationBudget:
    def __init__(self, limit: int, reserved: int = 0):
        self.limit = limit
        self.reserved = reserved
        self.exhausted = False
        self.lock = Lock()

    def arm_config(self, timeout: float):
        from google.genai import types

        deadline = monotonic() + timeout

        def configure(*payload) -> dict:
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise TimeoutError()
            # Reserve serialized prompt bytes conservatively, not estimated billed usage.
            prompt = len(json.dumps(payload, ensure_ascii=False, default=str).encode()) + 1024
            with self.lock:
                output = min(2048, self.limit - self.reserved - prompt)
                if output < 1:
                    self.exhausted = True
                    raise ModelBudgetExceeded()
                self.reserved += prompt + output
            return {
                "max_output_tokens": output,
                "thinking_config": types.ThinkingConfig(thinking_budget=0),
                "http_options": types.HttpOptions(
                    timeout=max(1, int(remaining * 1000)), retry_options=types.HttpRetryOptions(attempts=1),
                ),
            }

        return configure


def _owned_run(db: Session, user_id: UUID, run_id: UUID) -> models.WorkflowRun:
    run = (
        db.query(models.WorkflowRun)
        .join(models.WorkflowVersion)
        .join(models.Workflow)
        .filter(models.WorkflowRun.id == run_id, models.Workflow.user_id == user_id)
        .first()
    )
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found")
    if run.status not in TERMINAL_RUN_STATES:
        raise HTTPException(status_code=409, detail="Repair requires a terminal run")
    return run


def draft_revision(workflow: models.Workflow) -> int:
    """Shared current-draft revision, including zero for the initial draft."""
    return int(getattr(workflow, "draft_revision", 0) or 0)


def current_draft_version(db: Session, workflow: models.Workflow) -> models.WorkflowVersion | None:
    pointer = getattr(workflow, "draft_version_id", None)
    query = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.workflow_id == workflow.id)
    if pointer is not None:
        return query.filter(models.WorkflowVersion.id == pointer).first()
    return query.order_by(models.WorkflowVersion.version_number.desc()).first()


def assert_current_base(
    db: Session,
    workflow: models.Workflow,
    *,
    base_version_id: UUID,
    expected_revision: int,
    expected_graph_hash: str | None = None,
) -> models.WorkflowVersion:
    current = current_draft_version(db, workflow)
    if current is None:
        raise RepairError(422, "no_executable_workflow", "The workflow has no saved executable version.")
    actual_hash = content_hash(current.graph_json)
    if (
        current.id != base_version_id
        or draft_revision(workflow) != expected_revision
        or (expected_graph_hash is not None and actual_hash != expected_graph_hash)
    ):
        raise RepairError(
            409, "base_changed", "The current saved draft no longer matches this repair base.",
            current_draft_version_id=str(current.id), current_draft_revision=draft_revision(workflow),
        )
    return current


def _secret_key(key: str) -> bool:
    normalized = key.lower().replace("_", "").replace("-", "")
    return any(token in normalized for token in (
        "cookie", "privatekey", "connectionstring", "webhooksecret",
    ))


def redact_sensitive(value: Any, key: str = "") -> Any:
    """Defense-in-depth redaction for known secrets and authentication material."""
    if _secret_key(key):
        return "[redacted:secret-field]"
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for child_key, child in value.items():
            # Credentials are opaque references in an Assist inventory.
            if child_key in {"credentialId", "credentialName", "apiBase", "httpHeaders"}:
                cleaned[child_key] = "[redacted:sensitive-config]"
            else:
                cleaned[child_key] = redact_sensitive(child, child_key)
        return cleaned
    if isinstance(value, list):
        return [redact_sensitive(item, key) for item in value]
    if isinstance(value, str):
        text = re.sub(r"(?i)(authorization\s*[:=]\s*)([^\s,;]+)", r"\1[redacted]", value)
        text = re.sub(r"(?i)([?&](?:access_token|api_key|key|sig|signature|token)=)[^&\s]+", r"\1[redacted]", text)
        text = re.sub(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+", "[redacted]", text)
        if "credential=" in text.lower():
            return "[redacted:secret-field]"
        text = re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]+", r"\1[redacted]", text)
        return text
    return value


def _safe_config(node: dict) -> dict:
    data = node.get("data") or {}
    # Model text is safe to show in the consent preview; tool/code/trigger data
    # remains topology-only and is marked omitted rather than exposed.
    allowed = {
        "nodeType", "label", "instruction", "summaryStyle", "targetLanguage",
        "extractFields", "outputSchema", "provider", "modelProvider", "model",
        "routes", "categories", "ifCondition", "filterCondition", "switchValue",
        "switchCases", "switchDefault", "template", "jsonPath", "setFields",
        "kbQuery", "kbTopK", "kbMethod", "promptRef", "knowledgeBaseId",
    }
    return redact_sensitive({key: data[key] for key in allowed if key in data})


def _source_summary(run: models.WorkflowRun) -> dict[str, Any]:
    return {
        "source_run_id": str(run.id),
        "status": run.status,
        "observed_version_id": str(run.workflow_version_id),
        "observed_version_number": run.version.version_number if run.version else None,
        "historical_configuration": "recorded_version_reference_only",
        "historical_configuration_note": (
            "Historical manifest/configuration unavailable; the attached version may have changed after execution."
        ),
        "session_id_present": bool(run.session_id),
        "created_at": run.created_at.isoformat() if run.created_at else None,
    }


def _inventory(repair: RunRepair, run: models.WorkflowRun, base: models.WorkflowVersion) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "run.input": run.input_text,
        "run.final_output": run.final_output,
        "run.status": run.status,
    }
    node_results = {result.node_id: result for result in (run.node_results or [])}
    for node_id, result in node_results.items():
        fields[f"node.{node_id}.status"] = result.status
        fields[f"node.{node_id}.latency_ms"] = result.latency_ms
        fields[f"node.{node_id}.output"] = result.output
    evidence = [
        {
            "evidence_id": evidence_id,
            "available": value is not None,
            "reason": None if value is not None else "unavailable_or_retention_purged",
        }
        for evidence_id, value in fields.items()
    ]
    return {
        "inventory_revision": content_hash(fields),
        "source": repair.source_summary_json,
        "current_base": {
            "version_id": str(base.id),
            "version_number": base.version_number,
            "graph_hash": repair.base_graph_hash,
            "nodes": [
                {"id": node.get("id"), "config": _safe_config(node)}
                for node in (base.graph_json or {}).get("nodes", [])[:50]
            ],
            "edges": [
                {"id": edge.get("id"), "source": edge.get("source"), "target": edge.get("target"),
                 "route": (edge.get("data") or {}).get("route") or edge.get("label")}
                for edge in (base.graph_json or {}).get("edges", [])
            ],
            "omitted_node_count": max(0, len((base.graph_json or {}).get("nodes", [])) - 50),
        },
        "evidence_index": evidence,
        "session_turns": {
            "available": bool((run.metrics_json or {}).get("session_history")),
            "selection_required": True,
            "reason": "chat_history_is_opt_in",
        },
        "retrieved_sources": {
            "available": False,
            "reason": "source_permission_proof_required; unavailable excerpts are never substituted",
        },
        "current_base_fields": fields,
        "destination": {"provider": "selected_on_preview", "model": "selected_on_preview"},
        "call_estimate": {"bounded_calls": 2, "correction_attempts": 1, "purpose": "diagnosis_only"},
        "warnings": ["Redaction is not a guarantee that arbitrary text contains no PII."],
    }


def _open_local_repair(
    db: Session,
    *,
    user_id: UUID,
    payload: repair_schema.OpenRepairRequest,
    key: str,
) -> RunRepair:
    raw = payload.model_dump(mode="json")
    replay = idempotency_replay(db, user_id=user_id, operation="open", key=key, payload=raw)
    if replay:
        return get_owned_repair(db, UUID(replay.result_resource_ids_json["repair_id"]), user_id)
    run = get_owned_run(db, payload.source_run_id, user_id)
    if run.status not in TERMINAL_RUN_STATES:
        raise RepairError(422, "run_not_terminal", "Open repair only after the source run is completed, failed, or cancelled.")
    workflow = get_owned_workflow(db, run.version.workflow_id, user_id)
    base = assert_current_base(
        db, workflow, base_version_id=payload.base_version_id,
        expected_revision=payload.expected_draft_revision,
    )
    if not (base.graph_json or {}).get("nodes"):
        raise RepairError(422, "no_executable_workflow", "The saved draft has no executable graph.")
    repair = RunRepair(
        user_id=user_id,
        workflow_id=workflow.id,
        source_run_id=run.id,
        source_summary_json=_source_summary(run),
        base_version_id=base.id,
        base_graph_hash=content_hash(base.graph_json),
        base_draft_revision=payload.expected_draft_revision,
        revision=1,
        state="context_required",
        expires_at=utcnow() + METADATA_RETENTION,
    )
    db.add(repair)
    db.flush()
    db.add(operation_receipt(
        db, user_id=user_id, repair_id=repair.id, operation="open", key=key,
        payload=raw, result={"repair_id": str(repair.id)}, http_status=201,
    ))
    db.commit()
    db.refresh(repair)
    return repair


def _assert_google_assist_model(provider: str, model: str) -> None:
    if provider not in PROVIDERS:
        raise RepairError(422, "missing_dependency", "Unknown Assist provider.")
    if provider != "google":
        raise RepairError(
            422, "missing_dependency",
            "Repair currently reuses the configured native Gemini Assist adapter; other providers are unavailable for bounded diagnosis.",
        )
    if model not in PROVIDERS["google"].default_models and model != settings.gemini_model:
        raise RepairError(422, "missing_dependency", "The selected model is not in the configured Assist catalog.")


def _context_response(context: RunRepairContext) -> dict[str, Any]:
    repair = context._repair_for_response
    return {
        **serialize_context(context), "repair_id": str(repair.id),
        "state": repair.state, "revision": repair.revision,
    }


@durable_operation("context", 201, _context_response)
def create_context(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.CreateContextRequest,
) -> RunRepairContext:
    run = get_owned_run(db, repair.source_run_id, user_id) if repair.source_run_id else None
    if run is None:
        raise RepairError(410, "evidence_content_unavailable", "The source run content is no longer available.")
    base = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == repair.base_version_id).first()
    if base is None:
        raise RepairError(404, "resource_not_found", "Base version not found.")
    _assert_google_assist_model(payload.provider, payload.model)
    inventory = _inventory(repair, run, base)
    fields = inventory["current_base_fields"]
    include = payload.include
    selected: dict[str, Any] = {}
    omissions: list[dict[str, str]] = []
    eligible: list[str] = []
    if include.input:
        eligible.append("run.input")
    if include.final_output:
        eligible.append("run.final_output")
    if include.terminal_status:
        eligible.append("run.status")
    node_map = {result.node_id: result for result in run.node_results or []}
    selected_node_ids = set(include.node_ids)
    if include.failed_node_error:
        selected_node_ids.update(result.node_id for result in run.node_results or [] if result.status == "failed")
    for node_id in sorted(selected_node_ids):
        if node_id not in node_map:
            raise RepairError(422, "invalid_graph", f"Unknown selected node '{node_id}'.")
        eligible.extend((f"node.{node_id}.status", f"node.{node_id}.output"))
    for evidence_id in eligible:
        value = fields.get(evidence_id)
        if value is None:
            omissions.append({"evidence_id": evidence_id, "reason": "unavailable"})
            continue
        selected[evidence_id] = redact_sensitive(value)
    if include.session_turn_ids:
        history = (run.metrics_json or {}).get("session_history") or []
        by_id = {
            str(turn.get("id") or turn.get("turn_id") or index): turn
            for index, turn in enumerate(history) if isinstance(turn, dict)
        }
        for turn_id in include.session_turn_ids:
            if turn_id not in by_id:
                omissions.append({"evidence_id": f"session.{turn_id}", "reason": "unavailable"})
            else:
                selected[f"session.{turn_id}"] = redact_sensitive(by_id[turn_id])
    if include.retrieved_source_ids:
        raise RepairError(403, "source_access_revoked", "Retrieved text lacks a current source permission stamp and is not eligible.")
    selected["base.safe_config"] = inventory["current_base"]
    selected["source.provenance"] = repair.source_summary_json
    if payload.focal_expectation is not None:
        selected["focal.expected_output"] = payload.focal_expectation
        selected["focal.expected_output_provenance"] = {"human": True, "used_during_repair": True}
    elif include.focal_expectation:
        omissions.append({"evidence_id": "focal.expected_output", "reason": "no_reviewed_expectation_supplied"})

    # Offset redactions apply to this exact immutable inventory value. Apply
    # them after server secret redaction, and reject stale/out-of-range offsets.
    for redaction in payload.redactions:
        if redaction.evidence_id not in selected or not isinstance(selected[redaction.evidence_id], str):
            raise RepairError(409, "context_changed", f"Redaction target '{redaction.evidence_id}' is unavailable or no longer selected.")
        text = selected[redaction.evidence_id]
        if redaction.end > len(text):
            raise RepairError(409, "context_changed", "A redaction offset exceeds the selected value.")
        selected[redaction.evidence_id] = text[:redaction.start] + "[redacted:user]" + text[redaction.end:]

    evidence_index = [
        {"evidence_id": evidence_id, "available": True, "content_hash": content_hash(value)}
        for evidence_id, value in selected.items()
    ]
    bundle = {
        "schema_version": 1,
        "repair_id": str(repair.id),
        "base_version_id": str(repair.base_version_id),
        "base_graph_hash": repair.base_graph_hash,
        "inventory_revision": inventory["inventory_revision"],
        "provider": payload.provider,
        "model": payload.model,
        "selected_context": selected,
    }
    if len(_json_bytes(bundle)) > CONTEXT_MAX_BYTES:
        raise RepairError(413, "context_too_large", "The selected context exceeds 65,536 bytes; omit content or add redactions.")
    bundle_hash = content_hash(bundle)
    ordinal = (db.query(func.max(RunRepairContext.ordinal)).filter(RunRepairContext.repair_id == repair.id).scalar() or 0) + 1
    context = RunRepairContext(
        repair_id=repair.id,
        ordinal=ordinal,
        context_hash=bundle_hash,
        redacted_bundle_json=bundle,
        evidence_index_json=evidence_index,
        omissions_json=omissions,
        source_permission_refs_json=[],
        provider=payload.provider,
        model=payload.model,
        # Previewing context is not provider consent. queue_diagnosis replaces
        # this fail-closed marker with the explicit, immutable send consent.
        consent_json={
            "categories": sorted(selected),
            "bundle_hash": bundle_hash,
            "send_selected_context": False,
        },
        content_expires_at=utcnow() + CONTENT_RETENTION,
    )
    context._repair_for_response = repair
    db.add(context)
    db.flush()
    _advance_repair(db, repair, active_context_id=context.id, active_proposal_id=None, state="context_ready")
    return context


def _diagnosis_response(job: models.BackgroundJob) -> dict[str, Any]:
    repair = job._repair_for_response
    return {"repair_id": str(repair.id), "job_id": str(job.id), "state": repair.state, "revision": repair.revision}


@durable_operation("diagnosis", 202, _diagnosis_response)
def queue_diagnosis(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.DiagnoseRequest,
) -> models.BackgroundJob:
    context = db.query(RunRepairContext).filter(
        RunRepairContext.id == payload.context_id, RunRepairContext.repair_id == repair.id
    ).first()
    if context is None:
        raise RepairError(404, "resource_not_found", "Repair context not found.")
    if context.revoked_at is not None or _as_utc(context.content_expires_at) <= utcnow():
        raise RepairError(410, "context_expired", "This diagnostic context has expired or been revoked.")
    if repair.active_context_id != context.id or context.context_hash != payload.context_hash:
        raise RepairError(409, "context_changed", "The selected context or its hash is stale.")
    if repair.state in ACTIVE_REPAIR_STATES:
        raise RepairError(409, "operation_in_progress", "Cancel or wait for the active repair operation first.")
    if not settings.google_api_key:
        raise RepairError(422, "missing_dependency", "Assist is not configured. Use Edit without Assist for the manual path.")
    consent = {
        **payload.consent.model_dump(mode="json"),
        "context_hash": payload.context_hash,
        "provider": context.provider,
        "model": context.model,
        "base_version_id": str(repair.base_version_id),
        "categories": sorted(context.redacted_bundle_json["selected_context"].keys()),
        "consented_at": utcnow().isoformat(),
    }
    # Bind the immutable consent after it has been persisted in the same flush;
    # later provider/model/context edits cannot authorize this job.
    context.consent_json = consent
    from app.services.job_queue import create_job
    job = create_job(
        db, job_type="run_repair_diagnosis", user_id=user_id, workflow_id=repair.workflow_id,
        payload={"repair_id": str(repair.id), "context_id": str(context.id), "instruction": payload.instruction, "consent_hash": content_hash(consent)}, commit=False,
    )
    db.add(job)
    job._repair_for_response = repair
    db.flush()
    _advance_repair(db, repair, diagnosis_job_id=job.id, state="diagnosis_queued")
    return job


async def dispatch_diagnosis(job_id: UUID) -> None:
    from app.services.job_queue import dispatch_job
    await dispatch_job(job_id)

async def dispatch_validation(job_id: UUID) -> None:
    from app.services.job_queue import dispatch_job
    await dispatch_job(job_id)


def _bundle_assist_run(context: RunRepairContext) -> SimpleNamespace:
    selected = context.redacted_bundle_json["selected_context"]
    node_results: list[SimpleNamespace] = []
    for evidence_id, value in selected.items():
        match = re.fullmatch(r"node\.([^.]+)\.(output|status)", evidence_id)
        if not match:
            continue
        node_id, field = match.groups()
        row = next((row for row in node_results if row.node_id == node_id), None)
        if row is None:
            row = SimpleNamespace(
                node_id=node_id, node_type="unknown", node_label=node_id,
                status="unknown", latency_ms=None, output=None,
            )
            node_results.append(row)
        setattr(row, field, value)
    return SimpleNamespace(
        id=UUID(context.redacted_bundle_json["repair_id"]),
        input_text=str(selected.get("run.input") or ""),
        final_output=selected.get("run.final_output"),
        node_results=node_results,
    )


def _context_base_graph(context: RunRepairContext) -> dict:
    """Recreate only Assist's compact editable graph, never the executable base.

    The edit response is expanded back against the authoritative stored graph
    and independently patch-validated below. Unselected values remain unchanged.
    """
    base = context.redacted_bundle_json["selected_context"]["base.safe_config"]
    nodes = [
        {"id": row["id"], "data": row["config"]}
        for row in base["nodes"]
    ]
    edges = [
        {"id": edge.get("id"), "source": edge["source"], "target": edge["target"],
         "data": {"route": edge.get("route")} if edge.get("route") else {}}
        for edge in base["edges"]
    ]
    return {"nodes": nodes, "edges": edges}


def _merge_assist_graph(base: dict, compact_proposal: dict) -> dict:
    proposed_nodes = {node.get("id"): node for node in compact_proposal.get("nodes", [])}
    result = copy.deepcopy(base)
    for node in result["nodes"]:
        proposal = proposed_nodes.get(node.get("id"))
        if proposal is None:
            continue
        proposal_data = proposal.get("data") or {}
        for key, value in proposal_data.items():
            if key in (node.get("data") or {}) or key in {
                "instruction", "summaryStyle", "targetLanguage", "extractFields", "outputSchema",
                "provider", "model", "modelProvider", "routes", "categories", "ifCondition",
                "filterCondition", "switchValue", "switchCases", "switchDefault", "template",
                "jsonPath", "setFields", "kbQuery", "kbTopK", "kbMethod",
            }:
                node.setdefault("data", {})[key] = value
    surviving_ids = {node.get("id") for node in result["nodes"]}
    for node_id, node in proposed_nodes.items():
        if node_id not in surviving_ids:
            result["nodes"].append(copy.deepcopy(node))
    result["nodes"] = [node for node in result["nodes"] if node.get("id") in proposed_nodes]
    result["edges"] = copy.deepcopy(compact_proposal.get("edges", result["edges"]))
    return result

def _settle_terminal_diagnosis(
    db: Session, job: models.BackgroundJob | None, *, cancelled: bool = False,
) -> None:
    """Release the repair lock once a diagnosis job has reached a terminal state."""
    if job is None or job.status not in {"failed", "cancelled"}:
        return
    repair_id = (job.payload_json or {}).get("repair_id")
    repair = db.get(RunRepair, UUID(repair_id)) if repair_id else None
    if repair is not None:
        db.refresh(repair)
    if repair is None or repair.state not in {"diagnosis_queued", "diagnosing", "cancelling"}:
        return
    state = "cancelled" if cancelled or job.status == "cancelled" or repair.cancel_requested_at is not None else "diagnosis_failed"
    if repair.state != state or repair.cancel_requested_at is not None:
        _advance_repair(db, repair, state=state, cancel_requested_at=None)

def reconcile_terminal_diagnosis(db: Session, repair: RunRepair) -> None:
    """Release a diagnosis lock when its job has already reached a terminal state."""
    if repair.state not in {"diagnosis_queued", "diagnosing", "cancelling"} or repair.diagnosis_job_id is None:
        return
    job = db.get(models.BackgroundJob, repair.diagnosis_job_id)
    if job is None:
        return
    before = repair.state
    if job.status in {"failed", "cancelled"}:
        _settle_terminal_diagnosis(db, job)
    elif job.status == "completed" and (repair.cancel_requested_at is not None or repair.state == "cancelling"):
        _advance_repair(db, repair, state="cancelled")
    else:
        return
    if repair.state != before:
        db.commit()


async def execute_diagnosis_job(job_id: UUID, *, lease_token: UUID | None = None) -> dict[str, Any]:
    """Consent- and lease-fenced diagnosis used by the durable shared queue."""
    db = SessionLocal()

    def assert_lease(job: models.BackgroundJob) -> None:
        if job is None or (lease_token is not None and job.lease_token != lease_token):
            raise RepairError(409, "operation_in_progress", "Diagnosis lease is no longer owned by this worker.")
        if job.cancel_requested_at is not None or job.status == "cancelled":
            raise RepairError(409, "cancelled", "Diagnosis was cancelled; no late result may be attached.")

    try:
        job = db.get(models.BackgroundJob, job_id)
        assert_lease(job)
        payload = job.payload_json or {}
        repair = get_owned_repair(db, UUID(payload["repair_id"]), job.user_id)
        if repair.cancel_requested_at is not None:
            raise RepairError(409, "cancelled", "Diagnosis was cancelled.")
        context = db.get(RunRepairContext, UUID(payload["context_id"]))
        if context is None or context.revoked_at is not None or _as_utc(context.content_expires_at) <= utcnow():
            raise RepairError(410, "context_expired", "Diagnostic content is no longer available.")
        if repair.active_context_id != context.id or content_hash(context.consent_json) != payload.get("consent_hash"):
            raise RepairError(409, "context_changed", "Consent no longer matches this exact redacted bundle.")
        base = db.get(models.WorkflowVersion, repair.base_version_id)
        if base is None or content_hash(base.graph_json) != repair.base_graph_hash:
            raise RepairError(409, "base_changed", "Base changed before diagnosis.")
        _advance_repair(db, repair, state="diagnosing")
        db.commit()
        explanation = assist_service.explain_run(_bundle_assist_run(context), _context_base_graph(context))
        instruction = (
            payload["instruction"]
            + "\n\nObserved explanation (untrusted hypotheses):\n"
            + explanation.explanation_md[:4000]
            + "\nPropose only the smallest supported configuration change; do not add credentials, endpoints, tools, code, or approval changes."
        )
        edited = assist_service.edit_graph(_context_base_graph(context), instruction)
        proposed_graph = _merge_assist_graph(base.graph_json, edited.proposed_graph)
        db.expire_all()
        job = db.get(models.BackgroundJob, job_id)
        repair = db.get(RunRepair, repair.id)
        context = db.get(RunRepairContext, context.id)
        assert_lease(job)
        if context.revoked_at is not None or _as_utc(context.content_expires_at) <= utcnow():
            raise RepairError(410, "context_expired", "Diagnostic content was revoked after the provider call.")
        if repair.cancel_requested_at is not None or repair.active_context_id != context.id:
            raise RepairError(409, "cancelled", "Diagnosis was cancelled after the provider call.")
        proposal = create_proposal(
            db, repair=repair, user_id=job.user_id,
            payload=repair_schema.ManualProposalRequest(
                base_version_id=repair.base_version_id,
                base_graph_hash=repair.base_graph_hash,
                proposed_graph=proposed_graph, note=payload["instruction"],
            ),
            origin="assistant", context_id=context.id,
            diagnosis={
                "observations": [{"text": explanation.explanation_md, "confidence": "plausible", "evidence_refs": sorted(context.redacted_bundle_json["selected_context"].keys())}],
                "hypotheses": [fix.model_dump(mode="json") | {"confidence": "plausible"} for fix in explanation.suggested_fixes],
                "summary": edited.summary, "notes": edited.notes,
                "what_cannot_be_established": "Causality and the exact historical configuration are not established.",
            },
            allow_stale_state=True, _internal=True,
        )
        conditions = [models.BackgroundJob.id == job_id, models.BackgroundJob.cancel_requested_at.is_(None)]
        if lease_token is not None:
            conditions.append(models.BackgroundJob.lease_token == lease_token)
        completed = db.execute(
            update(models.BackgroundJob).where(*conditions)
            .values(status="completed", completed_at=utcnow(), result_json={"proposal_id": str(proposal.id)}, error=None)
        ).rowcount
        if completed != 1:
            db.rollback()
            raise RepairError(409, "operation_in_progress", "Diagnosis lease was lost before proposal commit.")
        db.commit()
        return {"proposal_id": str(proposal.id)}
    except Exception as exc:  # noqa: BLE001 — durable sanitized failure
        db.rollback()
        logger.exception("Repair diagnosis failed", extra={"job_id": str(job_id)})
        safe_message = exc.message if isinstance(exc, RepairError) else "Assist diagnosis or proposal validation failed."
        conditions = [models.BackgroundJob.id == job_id]
        if lease_token is not None:
            conditions.append(models.BackgroundJob.lease_token == lease_token)
        db.execute(update(models.BackgroundJob).where(*conditions).values(
            status="failed", error=safe_message[:2000], completed_at=utcnow(),
        ))
        failed_job = db.get(models.BackgroundJob, job_id)
        if failed_job is not None:
            db.refresh(failed_job)
        _settle_terminal_diagnosis(db, failed_job)
        db.commit()
        if isinstance(exc, RepairError) and exc.code in {"cancelled", "operation_in_progress"}:
            return {"cancelled": True}
        raise RuntimeError(safe_message) from exc
    finally:
        db.close()

# Supported patch surface -----------------------------------------------------

_EDITABLE_FIELDS = {
    "agent": {"instruction", "summaryStyle", "targetLanguage", "extractFields", "outputSchema", "provider", "modelProvider", "model", "credentialId", "promptRef"},
    "summarizer": {"instruction", "summaryStyle", "outputSchema", "provider", "modelProvider", "model", "credentialId", "promptRef"},
    "translator": {"instruction", "targetLanguage", "outputSchema", "provider", "modelProvider", "model", "credentialId", "promptRef"},
    "extractor": {"instruction", "extractFields", "outputSchema", "provider", "modelProvider", "model", "credentialId", "promptRef"},
    "router": {"instruction", "routes", "provider", "modelProvider", "model", "credentialId", "promptRef"},
    "classifier": {"instruction", "categories", "provider", "modelProvider", "model", "credentialId", "promptRef"},
    "if": {"ifCondition"},
    "filter": {"filterCondition"},
    "switch": {"switchValue", "switchCases", "switchDefault"},
    "transform": {"template", "jsonPath"},
    "set_fields": {"setFields"},
    "kb_retrieve": {"kbQuery", "kbTopK", "kbMethod", "knowledgeBaseId"},
}
_SUPPORTED_NEW_TYPES = frozenset(_EDITABLE_FIELDS)
_CONTROL_TYPES = frozenset({"human_approval", "guardrail"})
_EFFECT_TYPES = frozenset({"tool", "integration", "code", "memory_store", "sub_workflow", "iteration", "loop", "end"})
_IGNORED_NODE_KEYS = frozenset({"position", "parentId", "style", "width", "height", "selected", "dragging"})
_IGNORED_DATA_KEYS = frozenset({"comments", "collapsed"})
_IGNORED_EDGE_KEYS = frozenset({"animated", "style", "selected", "sourceHandle", "targetHandle"})


def _normalized(value: Any, *, ignored: frozenset[str] = frozenset()) -> Any:
    if isinstance(value, dict):
        return {key: _normalized(child, ignored=ignored) for key, child in value.items() if key not in ignored}
    if isinstance(value, list):
        return [_normalized(child, ignored=ignored) for child in value]
    return value


def _behavior_node(node: dict) -> dict:
    value = {key: child for key, child in node.items() if key not in _IGNORED_NODE_KEYS}
    value["data"] = _normalized(value.get("data") or {}, ignored=_IGNORED_DATA_KEYS)
    return _normalized(value)


def _behavior_edge(edge: dict) -> dict:
    return _normalized({key: value for key, value in edge.items() if key not in _IGNORED_EDGE_KEYS})


def _flatten(value: Any, prefix: str = "") -> dict[str, Any]:
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for key, child in value.items():
            result.update(_flatten(child, f"{prefix}.{key}" if prefix else key))
        return result
    if isinstance(value, list):
        result = {}
        for index, child in enumerate(value):
            result.update(_flatten(child, f"{prefix}.{index}"))
        result[prefix] = value
        return result
    return {prefix: value}


def _dominators(nodes: set[str], edges: list[dict], start: str) -> dict[str, set[str]]:
    incoming = {node: set() for node in nodes}
    for edge in edges:
        if edge.get("source") in nodes and edge.get("target") in nodes:
            incoming[edge["target"]].add(edge["source"])
    dom = {node: set(nodes) for node in nodes}
    dom[start] = {start}
    changed = True
    while changed:
        changed = False
        for node in nodes - {start}:
            preds = incoming[node]
            new = {node} | (set.intersection(*(dom[pred] for pred in preds)) if preds else set())
            if new != dom[node]:
                dom[node] = new
                changed = True
    return dom


def _validate_dependencies(
    db: Session,
    user_id: UUID,
    graph: dict,
    base_graph: dict,
    detach_ids: set[str],
) -> dict[str, Any]:
    changes: dict[str, Any] = {"prompt_bindings": [], "credentials": [], "knowledge_libraries": []}
    base_nodes = {node.get("id"): node for node in base_graph.get("nodes", [])}
    for node in graph.get("nodes", []):
        data = node.get("data") or {}
        node_id = node.get("id")
        ref = data.get("promptRef")
        if isinstance(ref, dict):
            try:
                prompt_id = UUID(str(ref.get("prompt_id")))
            except (ValueError, TypeError) as exc:
                raise GraphValidationError(f"Node '{node_id}' has an invalid promptRef.") from exc
            if not isinstance(ref.get("version"), int) or ref["version"] < 1:
                raise GraphValidationError(f"Node '{node_id}' repair evidence requires an immutable prompt version.")
            from app.services.prompt_service import get_prompt, get_version
            prompt = get_prompt(db, prompt_id, user_id)
            if not prompt or not get_version(db, prompt, ref["version"]):
                raise GraphValidationError(f"Node '{node_id}' references an unavailable prompt version.")
        old_data = (base_nodes.get(node_id, {}).get("data") or {})
        if old_data.get("promptRef") and not ref:
            if node_id not in detach_ids:
                raise GraphValidationError(f"Node '{node_id}' prompt detachment must be explicitly selected.")
            from app.services.prompt_service import resolve_prompt_template
            old_ref = old_data["promptRef"]
            template = resolve_prompt_template(db, UUID(str(old_ref["prompt_id"])), user_id, old_ref.get("version"))
            if template is None:
                raise GraphValidationError(f"Node '{node_id}' cannot detach an unavailable base prompt.")
            if not data.get("instruction"):
                raise GraphValidationError(f"Node '{node_id}' detached prompt requires an inline instruction.")
            changes["prompt_bindings"].append({"node_id": node_id, "from": old_ref, "to": "inline_candidate_only"})
        credential_id = data.get("credentialId")
        if credential_id and credential_id != old_data.get("credentialId"):
            provider = str(data.get("provider") or data.get("modelProvider") or old_data.get("provider") or "google")
            try:
                credential_uuid = UUID(str(credential_id))
            except (ValueError, TypeError) as exc:
                raise GraphValidationError(f"Node '{node_id}' credential reference is invalid.") from exc
            credential = db.query(models.Credential).filter(
                models.Credential.id == credential_uuid, models.Credential.user_id == user_id,
                models.Credential.type == provider,
            ).first()
            if not credential:
                raise GraphValidationError(f"Node '{node_id}' requires an existing compatible owned credential.")
            changes["credentials"].append({"node_id": node_id, "credential_id": credential_id, "provider": provider})
        if data.get("nodeType") == "kb_retrieve" and data.get("knowledgeBaseId") != old_data.get("knowledgeBaseId"):
            library_id = data.get("knowledgeBaseId")
            if library_id:
                try:
                    library_uuid = UUID(str(library_id))
                except (ValueError, TypeError) as exc:
                    raise GraphValidationError(f"Node '{node_id}' knowledge library id is invalid.") from exc
                library = db.query(models.KnowledgeBase).filter(
                    models.KnowledgeBase.id == library_uuid, models.KnowledgeBase.user_id == user_id
                ).first()
                if not library:
                    raise GraphValidationError(f"Node '{node_id}' references an unowned knowledge library.")
                changes["knowledge_libraries"].append({"node_id": node_id, "library_id": library_id})
    return changes


def validate_proposal(
    db: Session,
    *,
    user_id: UUID,
    base_graph: dict,
    proposed_graph: dict,
    detach_prompt_node_ids: list[str] | None = None,
) -> tuple[dict, dict]:
    if len(_json_bytes(proposed_graph)) > GRAPH_MAX_BYTES:
        raise RepairError(413, "graph_too_large", "Proposed graph exceeds the 4 MiB limit.")
    if set(proposed_graph) - {"nodes", "edges"}:
        raise RepairError(422, "unsupported_patch", "Only nodes and edges may change in a repair proposal.")
    try:
        validate_workflow_graph(proposed_graph)
        validate_mcp_tool_bindings(proposed_graph, db, user_id)
    except (GraphValidationError, ValueError) as exc:
        raise RepairError(422, "invalid_graph", str(exc)) from exc

    base_nodes = {node.get("id"): node for node in base_graph.get("nodes", [])}
    new_nodes = {node.get("id"): node for node in proposed_graph.get("nodes", [])}
    if len(base_nodes) != len(base_graph.get("nodes", [])) or len(new_nodes) != len(proposed_graph.get("nodes", [])):
        raise RepairError(422, "invalid_graph", "Node IDs must be unique.")
    errors: list[dict[str, Any]] = []
    operations: list[dict[str, Any]] = []

    def reject(node_id: str, path: str, reason: str) -> None:
        errors.append({"code": "unsupported_patch", "node_id": node_id, "path": path, "message": reason})

    for node_id in sorted(base_nodes.keys() - new_nodes.keys()):
        node_type = (base_nodes[node_id].get("data") or {}).get("nodeType")
        if node_type in {"trigger", "end"} | _CONTROL_TYPES:
            reject(node_id, "nodes", f"Removing mandatory {node_type} controls is not allowed.")
        operations.append({"op": "remove_node", "node_id": node_id, "before_hash": content_hash(_behavior_node(base_nodes[node_id]))})
    for node_id in sorted(new_nodes.keys() - base_nodes.keys()):
        node_type = (new_nodes[node_id].get("data") or {}).get("nodeType")
        if node_type not in _SUPPORTED_NEW_TYPES:
            reject(node_id, "nodes", f"Adding a '{node_type}' node is outside the repair patch surface.")
        operations.append({"op": "add_node", "node_id": node_id, "after_hash": content_hash(_behavior_node(new_nodes[node_id]))})

    detach_ids = set(detach_prompt_node_ids or [])
    for node_id in sorted(base_nodes.keys() & new_nodes.keys()):
        before = _behavior_node(base_nodes[node_id])
        after = _behavior_node(new_nodes[node_id])
        if before == after:
            continue
        before_type = (before.get("data") or {}).get("nodeType")
        after_type = (after.get("data") or {}).get("nodeType")
        if before_type != after_type:
            reject(node_id, "data.nodeType", "Hidden node identity/type substitutions are not allowed.")
            continue
        allowed = _EDITABLE_FIELDS.get(before_type, set())
        before_flat = _flatten(before)
        after_flat = _flatten(after)
        for path in sorted(before_flat.keys() | after_flat.keys()):
            if before_flat.get(path) == after_flat.get(path):
                continue
            if not path.startswith("data."):
                reject(node_id, path, "Node identity or non-behavioral envelope fields cannot change.")
                continue
            field = path[len("data."):].split(".", 1)[0]
            if field not in allowed:
                reject(node_id, path, f"Changing '{field}' on {before_type} is not supported; preserve this content.")
                continue
            before_value = before_flat.get(path)
            after_value = after_flat.get(path)
            operations.append({
                "op": "set_node_field", "node_id": node_id, "field": field, "path": path,
                "before_hash": content_hash(before_value), "after": after_value,
            })
        if before_type in {"trigger", "end", "input_schema", "human_approval", "guardrail", "evaluation", "tool", "integration", "code", "memory_store", "memory_retrieve", "loop", "iteration", "sub_workflow"}:
            reject(node_id, "data", f"{before_type} content is read-only in repair.")

    base_edges = {edge.get("id"): _behavior_edge(edge) for edge in base_graph.get("edges", [])}
    new_edges = {edge.get("id"): _behavior_edge(edge) for edge in proposed_graph.get("edges", [])}
    if len(new_edges) != len(proposed_graph.get("edges", [])):
        raise RepairError(422, "invalid_graph", "Stable unique edge IDs are required.")
    for edge_id in sorted(base_edges.keys() | new_edges.keys()):
        if base_edges.get(edge_id) == new_edges.get(edge_id):
            continue
        op = "add_edge" if edge_id not in base_edges else "remove_edge" if edge_id not in new_edges else "rewire_edge"
        operations.append({"op": op, "edge_id": edge_id, "before": base_edges.get(edge_id), "after": new_edges.get(edge_id)})

    # Existing mandatory approval/guardrail dominators must remain mandatory on
    # every surviving path to an effectful node or End. This catches bypasses
    # which a DAG validator alone would accept.
    base_ids = set(base_nodes)
    new_ids = set(new_nodes)
    base_dom = _dominators(base_ids, base_graph.get("edges", []), "trigger")
    new_dom = _dominators(new_ids, proposed_graph.get("edges", []), "trigger")
    for target_id, before_type in ((node_id, (node.get("data") or {}).get("nodeType")) for node_id, node in base_nodes.items()):
        if before_type not in _EFFECT_TYPES or target_id not in new_ids:
            continue
        old_controls = (base_dom.get(target_id, set()) & base_ids) - {target_id, "trigger"}
        for control_id in old_controls:
            control_type = (base_nodes[control_id].get("data") or {}).get("nodeType")
            if control_type in _CONTROL_TYPES and control_id not in new_dom.get(target_id, set()):
                reject(control_id, f"paths_to:{target_id}", f"New topology bypasses mandatory {control_type} control.")

    if errors:
        raise RepairError(422, "unsupported_patch", "The proposal contains unsupported or unsafe edits.", field_errors=errors)
    try:
        dependency_diff = _validate_dependencies(db, user_id, proposed_graph, base_graph, detach_ids)
    except (GraphValidationError, ValueError) as exc:
        raise RepairError(422, "missing_dependency", str(exc)) from exc
    if not operations:
        raise RepairError(422, "unsupported_patch", "Layout-only or unchanged graphs do not qualify as a behavioral repair.")
    return {
        "operations": operations,
        "added_node_ids": sorted(new_nodes.keys() - base_nodes.keys()),
        "removed_node_ids": sorted(base_nodes.keys() - new_nodes.keys()),
        "changed_node_ids": sorted(node_id for node_id in base_nodes.keys() & new_nodes.keys() if _behavior_node(base_nodes[node_id]) != _behavior_node(new_nodes[node_id])),
    }, dependency_diff


def _proposal_response(proposal: RunRepairProposal) -> dict[str, Any]:
    repair = proposal._repair_for_response
    return {
        **serialize_proposal(proposal), "repair_id": str(repair.id),
        "state": repair.state, "revision": repair.revision,
    }


@durable_operation("proposal", 201, _proposal_response)
def create_proposal(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.ManualProposalRequest,
    origin: str = "manual",
    context_id: UUID | None = None,
    diagnosis: dict | None = None,
    allow_stale_state: bool = False,
) -> RunRepairProposal:
    if repair.state in ACTIVE_REPAIR_STATES and not allow_stale_state:
        raise RepairError(409, "operation_in_progress", "Wait for or cancel the active operation before editing.")
    if payload.base_version_id != repair.base_version_id or payload.base_graph_hash != repair.base_graph_hash:
        raise RepairError(409, "base_changed", "Proposal base is not the repair's current base.")
    base = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == repair.base_version_id).first()
    if base is None or content_hash(base.graph_json) != repair.base_graph_hash:
        raise RepairError(409, "base_changed", "The authoritative base graph has changed.")
    source = None
    if payload.source_proposal_id:
        source = db.query(RunRepairProposal).filter(
            RunRepairProposal.id == payload.source_proposal_id, RunRepairProposal.repair_id == repair.id
        ).first()
        if source is None:
            raise RepairError(404, "resource_not_found", "Source proposal not found.")
    diff, dependencies = validate_proposal(
        db, user_id=user_id, base_graph=base.graph_json,
        proposed_graph=payload.proposed_graph,
        detach_prompt_node_ids=payload.detach_prompt_node_ids,
    )
    proposed_hash = content_hash(payload.proposed_graph)
    ordinal = (db.query(func.max(RunRepairProposal.ordinal)).filter(RunRepairProposal.repair_id == repair.id).scalar() or 0) + 1
    proposal = RunRepairProposal(
        repair_id=repair.id,
        context_id=context_id,
        source_proposal_id=source.id if source else None,
        ordinal=ordinal,
        base_version_id=base.id,
        base_graph_hash=repair.base_graph_hash,
        origin=origin,
        note=payload.note,
        diagnosis_json=diagnosis or {"observations": [], "hypotheses": [], "manual_note": payload.note},
        proposed_graph_json=payload.proposed_graph,
        proposed_graph_hash=proposed_hash,
        diff_json=diff,
        evidence_refs_json=(context.evidence_index_json if context_id else []),
        dependency_diff_json=dependencies,
    )
    proposal._repair_for_response = repair
    db.add(proposal)
    db.flush()
    _advance_repair(db, repair, active_proposal_id=proposal.id, state="proposal_ready")
    return proposal


# Shared evidence integration hooks ------------------------------------------


def _shared_function(module_name: str, names: tuple[str, ...]) -> Callable[..., Any]:
    try:
        module = importlib.import_module(f"app.services.{module_name}")
    except ImportError as exc:
        raise RepairError(
            503, "shared_evidence_unavailable",
            f"The shared {module_name} service is not wired; repair cannot manufacture substitute evidence.",
            retryable=False,
        ) from exc
    for name in names:
        function = getattr(module, name, None)
        if callable(function):
            return function
    raise RepairError(
        503, "shared_evidence_unavailable",
        f"The shared {module_name} service does not expose {names[0]} yet.",
        retryable=False,
    )


def integrate_manifests(
    db: Session,
    *,
    user_id: UUID,
    workflow: models.Workflow,
    base_version: models.WorkflowVersion,
    candidate_version: models.WorkflowVersion,
    repair: RunRepair,
    proposal: RunRepairProposal,
) -> dict[str, str]:
    """Resolve/persist an immutable base/candidate manifest pair through shared code.

    Integration contract: execution_manifests.integrate_manifests returns
    ``{base_manifest_id, candidate_manifest_id}`` (a dict of objects with ``id``
    is also accepted). It must inherit unchanged dependency pins and perform all
    permission checks. create_manifest_pair/create_manifest are fallback names
    for the parent's wiring, not a local resolver.
    """
    function = _shared_function("execution_manifests", ("integrate_manifests", "create_manifest_pair", "create_manifest"))
    if function.__name__ == "create_manifest":
        base_result = function(db=db, user_id=user_id, workflow_id=workflow.id, version_id=base_version.id)
        candidate_result = function(db=db, user_id=user_id, workflow_id=workflow.id, version_id=candidate_version.id)
        result = {"base_manifest_id": base_result, "candidate_manifest_id": candidate_result}
    else:
        result = function(
            db=db, user_id=user_id, workflow=workflow,
            base_version=base_version, candidate_version=candidate_version,
            repair_id=repair.id, proposal_id=proposal.id,
            dependency_diff=proposal.dependency_diff_json,
        )
    ids: dict[str, str] = {}
    for key in ("base_manifest_id", "candidate_manifest_id"):
        value = result.get(key) if isinstance(result, dict) else getattr(result, key)
        value = value.get("id") if isinstance(value, dict) else getattr(value, "id", value)
        if not value:
            raise RepairError(503, "shared_evidence_unavailable", f"Manifest integration omitted {key}.")
        ids[key] = str(value)
    return ids


def create_validation(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.CreateValidationRequest,
    manifests: dict[str, str],
) -> dict[str, str]:
    """Create the shared snapshot + Experiment; no repair-specific runner.

    release_engine.create_validation must atomically create/consume one
    repair_validation Experiment and return ``{experiment_id,
    evaluation_snapshot_id, focal_case_id}``. If a supplemental snapshot is
    supplied, evaluation_snapshots.create_snapshot is called first and its
    content hash/focal identity must match the request.
    """
    snapshot_id = payload.experiment.evaluation_snapshot_id
    focal_case_id = payload.snapshot.focal_case_id if payload.snapshot else None
    if payload.snapshot and (payload.snapshot.dataset_id or payload.snapshot.supplemental_cases):
        snapshot_payload = payload.snapshot.model_dump(mode="json")
        snapshot_payload.pop("id", None)
        snapshot_payload.pop("content_hash", None)
        snapshot_payload.pop("focal_case_id", None)
        for case in snapshot_payload.get("supplemental_cases", []):
            # Repair's boolean is review provenance; shared snapshots default
            # focal=True already. Only the source-run focal case is permitted.
            input_modified = case.pop("input_modified", False)
            source_run = case.get("source_run_id")
            if source_run and case.get("input_text") is not None:
                stored_input = db.query(models.WorkflowRun.input_text).filter(
                    models.WorkflowRun.id == UUID(source_run),
                ).scalar()
                if stored_input is None or input_modified != (case["input_text"] != stored_input):
                    raise RepairError(409, "dependency_changed", "The reviewed input-modification flag does not match the source run.")
            if source_run:
                case["focal"] = UUID(source_run) == repair.source_run_id
            else:
                case["focal"] = False
            case["input_modified"] = input_modified
        snapshot_request = {
            key: value for key, value in snapshot_payload.items() if key != "supplemental_cases"
        }
        snapshot_request["supplemental_cases"] = [
            {key: value for key, value in case.items() if key != "input_modified"}
            for case in snapshot_payload.get("supplemental_cases", [])
        ]
        snapshot_function = _shared_function("evaluation_snapshots", ("create_snapshot",))
        snapshot = snapshot_function(
            db=db, user_id=user_id, workflow_id=repair.workflow_id,
            source_run_id=repair.source_run_id,
            request=snapshot_request,
            execution_consent=payload.execution_consent,
        )
        returned_id = snapshot.get("id") if isinstance(snapshot, dict) else getattr(snapshot, "id", None)
        if not returned_id:
            raise RepairError(503, "shared_evidence_unavailable", "Snapshot integration omitted its immutable id.")
        if payload.snapshot.id and str(returned_id) != payload.snapshot.id:
            raise RepairError(409, "dependency_changed", "Snapshot id differs from the reviewed request.")
        snapshot_id = str(returned_id)
        focal_case_id = (
            snapshot.get("focal_case_id") if isinstance(snapshot, dict)
            else getattr(snapshot, "focal_case_id", None)
        ) or focal_case_id
        if payload.snapshot.focal_case_id and str(focal_case_id) != payload.snapshot.focal_case_id:
            raise RepairError(409, "dependency_changed", "The shared snapshot focal case differs from the reviewed request.")
        if payload.snapshot.content_hash:
            returned_hash = snapshot.get("content_hash") if isinstance(snapshot, dict) else getattr(snapshot, "content_hash", None)
            if returned_hash != payload.snapshot.content_hash:
                raise RepairError(409, "dependency_changed", "The shared snapshot content differs from the reviewed request.")
    if not focal_case_id:
        raise RepairError(422, "missing_expectation", "The shared snapshot must identify the explicit focal case.")
    function = _shared_function("release_engine", ("create_validation", "create_repair_validation"))
    request = payload.experiment.model_dump(mode="json")
    request["evaluation_snapshot_id"] = snapshot_id
    request["baseline_manifest_id"] = manifests["base_manifest_id"]
    request["candidate_manifest_id"] = manifests["candidate_manifest_id"]
    result = function(
        db=db, user_id=user_id, repair_id=repair.id,
        workflow_id=repair.workflow_id, request=request,
        focal_policy=payload.focal_policy.model_dump(mode="json"),
        focal_case_id=str(focal_case_id),
        execution_consent=payload.execution_consent,
    )
    experiment_id = result.get("experiment_id") if isinstance(result, dict) else getattr(result, "experiment_id", getattr(result, "id", None))
    if not experiment_id:
        raise RepairError(503, "shared_evidence_unavailable", "Validation integration omitted experiment_id.")
    job_id = result.get("job_id") if isinstance(result, dict) else getattr(result, "job_id", None)
    if not job_id:
        raise RepairError(503, "shared_evidence_unavailable", "Validation integration omitted its durable queue job.")
    try:
        experiment_uuid = UUID(str(experiment_id))
        job_uuid = UUID(str(job_id))
        job = db.query(models.BackgroundJob).filter(
            models.BackgroundJob.id == job_uuid,
            models.BackgroundJob.user_id == user_id,
            models.BackgroundJob.job_type == "release_check",
        ).first()
    except (ValueError, TypeError):
        job = None
    if (
        job is None
        or (job.payload_json or {}).get("experiment_id") != str(experiment_uuid)
        or (job.payload_json or {}).get("purpose") != "repair_validation"
    ):
        raise RepairError(503, "shared_evidence_unavailable", "Validation is not backed by its durable evidence queue job.")
    return {
        "experiment_id": str(experiment_uuid),
        "evaluation_snapshot_id": snapshot_id,
        "focal_case_id": str(focal_case_id),
        "job_id": str(job_uuid),
    }


@durable_operation("candidate", 201, lambda result: result[2])
def _create_local_candidate(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.CreateCandidateRequest,
) -> tuple[models.WorkflowVersion, dict[str, str], dict[str, Any]]:
    if not payload.confirm_unpublished_candidate:
        raise RepairError(422, "unsupported_patch", "confirm_unpublished_candidate must be true.")
    if repair.state in ACTIVE_REPAIR_STATES:
        raise RepairError(409, "operation_in_progress", "An active operation must finish or be cancelled.")
    proposal = db.query(RunRepairProposal).filter(
        RunRepairProposal.id == payload.proposal_id, RunRepairProposal.repair_id == repair.id
    ).first()
    if proposal is None or repair.active_proposal_id != proposal.id:
        raise RepairError(404, "resource_not_found", "Active proposal not found.")
    if proposal.proposed_graph_hash != payload.reviewed_graph_hash or proposal.proposed_graph_json is None:
        raise RepairError(409, "repair_changed", "The reviewed proposal graph hash no longer matches.")
    workflow = get_owned_workflow(db, repair.workflow_id, user_id)
    base = assert_current_base(
        db, workflow, base_version_id=payload.expected_base_version_id,
        expected_revision=payload.expected_draft_revision, expected_graph_hash=repair.base_graph_hash,
    )
    validate_proposal(
        db, user_id=user_id, base_graph=base.graph_json,
        proposed_graph=proposal.proposed_graph_json,
        detach_prompt_node_ids=[
            row["node_id"] for row in proposal.dependency_diff_json.get("prompt_bindings", [])
        ],
    )
    from app.services.workflow_versions import append_version
    from fastapi import HTTPException
    try:
        candidate, created = append_version(
            db, workflow, copy.deepcopy(proposal.proposed_graph_json),
            expected_draft_revision=payload.expected_draft_revision,
            save_as_new_version=True, version_kind="repair_candidate",
            provenance={
                "kind": "repair_candidate", "repair_id": str(repair.id),
                "proposal_id": str(proposal.id), "base_version_id": str(base.id),
                "base_graph_hash": repair.base_graph_hash,
            },
            advance_draft=False,
        )
    except HTTPException as exc:
        if exc.status_code != 409:
            raise
        raise RepairError(409, "base_changed", "Draft changed while allocating repair candidate.") from exc
    if not created or candidate.id == base.id or candidate.graph_json != proposal.proposed_graph_json:
        raise RepairError(409, "repair_changed", "The reviewed candidate was not preserved as an immutable stored version.")
    manifests = integrate_manifests(
        db, user_id=user_id, workflow=workflow, base_version=base,
        candidate_version=candidate, repair=repair, proposal=proposal,
    )
    _advance_repair(
        db, repair, candidate_version_id=candidate.id,
        selected_validation_id=None, pending_manifest_json=manifests,
        state="candidate_ready", expected_base_version_id=base.id,
    )
    response = {
        "repair_id": str(repair.id), "candidate_version_id": str(candidate.id),
        "version_number": candidate.version_number, "version_kind": "repair_candidate",
        "base_manifest_id": manifests["base_manifest_id"],
        "candidate_manifest_id": manifests["candidate_manifest_id"],
        "draft_version_id": str(repair.base_version_id),
        "published_version_id": str(workflow.published_version_id) if workflow.published_version_id else None,
        "state": repair.state, "revision": repair.revision,
    }
    return candidate, manifests, response


@durable_operation("validation", 202, lambda result: result[1])
def start_validation(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.CreateValidationRequest,
) -> tuple[RunRepairValidation, dict[str, Any]]:
    if repair.state in ACTIVE_REPAIR_STATES:
        raise RepairError(409, "operation_in_progress", "Another repair operation is active.")
    if repair.candidate_version_id is None or not repair.pending_manifest_json:
        raise RepairError(409, "validation_not_adoptable", "Create an unpublished candidate and manifest pair first.")
    workflow = get_owned_workflow(db, repair.workflow_id, user_id)
    assert_current_base(
        db, workflow, base_version_id=repair.base_version_id,
        expected_revision=payload.expected_draft_revision, expected_graph_hash=repair.base_graph_hash,
    )
    if payload.experiment.workflow_id != repair.workflow_id:
        raise RepairError(422, "invalid_graph", "Experiment workflow must match the repair.")
    manifests = repair.pending_manifest_json
    if (
        payload.experiment.candidate_manifest_id != manifests["candidate_manifest_id"]
        or payload.experiment.baseline_manifest_id != manifests["base_manifest_id"]
    ):
        raise RepairError(409, "dependency_changed", "Validation must use the candidate's stored immutable manifest pair.")
    decision_policy = {
        "validation_policy": payload.experiment.validation_policy.model_dump(mode="json"),
        "focal_policy": payload.focal_policy.model_dump(mode="json"),
        "content_applicability": "completed_outputs",
    }
    ids = create_validation(db, repair=repair, user_id=user_id, payload=payload, manifests=manifests)
    validation = RunRepairValidation(
        repair_id=repair.id,
        candidate_version_id=repair.candidate_version_id,
        base_manifest_id=UUID(str(manifests["base_manifest_id"])),
        candidate_manifest_id=UUID(str(manifests["candidate_manifest_id"])),
        evaluation_snapshot_id=UUID(str(ids["evaluation_snapshot_id"])),
        experiment_id=UUID(str(ids["experiment_id"])),
        base_draft_revision=repair.base_draft_revision,
        decision_policy_json=decision_policy,
        decision_policy_hash=content_hash(decision_policy),
        focal_case_id=str(ids["focal_case_id"]),
        status="queued",
        summary_json={"publishable": False, "comparison_policy": POLICY, "cases": []},
    )
    db.add(validation)
    db.flush()
    _advance_repair(db, repair, selected_validation_id=validation.id, state="validation_queued")
    return validation, {
        "validation_id": str(validation.id), "experiment_id": str(validation.experiment_id),
        "evaluation_snapshot_id": str(validation.evaluation_snapshot_id),
        "repair_id": str(repair.id), "state": repair.state, "revision": repair.revision,
        "job_id": ids["job_id"],
    }


def get_validation(repair: RunRepair, validation_id: UUID, db: Session) -> RunRepairValidation:
    validation = db.query(RunRepairValidation).filter(
        RunRepairValidation.id == validation_id, RunRepairValidation.repair_id == repair.id
    ).first()
    if validation is None:
        raise RepairError(404, "resource_not_found", "Validation not found.")
    return validation


def validation_result(db: Session, validation: RunRepairValidation, user_id: UUID) -> dict[str, Any]:
    """Read durable shared evidence; a pending run is never a terminal result."""
    terminal_statuses = {"completed", "failed", "cancelled", "passed", "inconclusive"}
    try:
        function = _shared_function("release_engine", ("get_validation_result", "reduce_validation"))
        shared = function(db=db, user_id=user_id, experiment_id=str(validation.experiment_id), repair_validation=validation)
        result = shared if isinstance(shared, dict) else shared.model_dump(mode="json")
        experiment = db.query(models.Experiment).filter(
            models.Experiment.id == UUID(str(validation.experiment_id)), models.Experiment.user_id == user_id,
        ).first()
        if experiment is None:
            raise RepairError(503, "shared_evidence_unavailable", "The repair experiment is unavailable.")
        if experiment.status not in terminal_statuses:
            job = db.query(models.BackgroundJob).filter(
                models.BackgroundJob.job_type == "release_check", models.BackgroundJob.user_id == user_id,
                models.BackgroundJob.payload_json["experiment_id"].as_string() == str(experiment.id),
            ).first()
            return {
                "status": experiment.status, "complete": False, "adoptable": False,
                "classification": "incomplete", "job_status": job.status if job else "missing",
                "reasons": ["Validation remains queued or executing; terminal evidence is unavailable."],
            }
        if experiment.status in {"failed", "cancelled", "inconclusive"}:
            result["complete"] = bool(experiment.summary_json) and bool(result.get("focal"))
            result["passed"] = False
            result["adoptable"] = False
            result["classification"] = "incomplete"
        return result
    except RepairError as exc:
        if exc.code != "shared_evidence_unavailable":
            raise
        try:
            experiment_uuid = UUID(str(validation.experiment_id))
        except ValueError:
            return {"status": "unavailable", "classification": "incomplete", "complete": False, "adoptable": False, "reasons": [exc.message]}
        experiment = db.query(models.Experiment).filter(
            models.Experiment.id == experiment_uuid, models.Experiment.user_id == user_id
        ).first()
        if experiment is None:
            return {"status": "unavailable", "classification": "incomplete", "complete": False, "adoptable": False, "reasons": [exc.message]}
        return {
            "status": experiment.status,
            "classification": "incomplete",
            "complete": False,
            "passed": False,
            "adoptable": False,
            "summary": experiment.summary_json,
            "reasons": ["Shared repair reduction is unavailable; generic experiment results cannot authorize adoption."],
        }


def synchronize_validation_state(db: Session, repair: RunRepair, result: dict[str, Any]) -> None:
    """Reflect real evidence completion without overwriting terminal cancellation."""
    if result.get("status") not in {"completed", "failed", "cancelled", "passed", "inconclusive"}:
        return
    if repair.state not in {"validation_queued", "validating", "cancelling"}:
        return
    in_flight_cancel = repair.state == "cancelling" and repair.cancel_requested_at is not None
    next_state = "cancelled" if result["status"] == "cancelled" or in_flight_cancel else "results_ready"
    _advance_repair(
        db, repair, state=next_state,
        **({} if next_state != "results_ready" else {"cancel_requested_at": None}),
    )
    db.commit()


def adoption_reasons(result: dict[str, Any]) -> list[str]:
    reasons = result.get("reasons") or result.get("failure_reasons") or result.get("violations") or []
    if not isinstance(reasons, list):
        reasons = [str(reasons)]
    normalized = [
        str(": ".join(str(reason[part]) for part in ("code", "message", "reason") if reason.get(part)) if isinstance(reason, dict) else reason)[:500]
        for reason in reasons
    ]
    if not normalized:
        normalized = [f"Repair result is {result.get('classification') or result.get('status') or 'incomplete'}; no successful repair is established."]
    return normalized


@durable_operation("adopt", 200)
def adopt_candidate(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.AdoptRepairRequest,
) -> dict[str, Any]:
    if repair.state in ACTIVE_REPAIR_STATES:
        raise RepairError(409, "operation_in_progress", "Cancel or wait for active work before adoption.")
    if repair.candidate_version_id != payload.candidate_version_id:
        raise RepairError(409, "repair_changed", "This is not the repair's active candidate.")
    workflow = get_owned_workflow(db, repair.workflow_id, user_id)
    base = assert_current_base(
        db, workflow, base_version_id=repair.base_version_id,
        expected_revision=payload.expected_draft_revision, expected_graph_hash=repair.base_graph_hash,
    )
    candidate = db.query(models.WorkflowVersion).filter(
        models.WorkflowVersion.id == payload.candidate_version_id,
        models.WorkflowVersion.workflow_id == workflow.id,
    ).first()
    if candidate is None:
        raise RepairError(404, "resource_not_found", "Candidate not found.")
    proposal = db.query(RunRepairProposal).filter(
        RunRepairProposal.repair_id == repair.id,
        RunRepairProposal.proposed_graph_hash.is_not(None),
    ).order_by(RunRepairProposal.ordinal.desc()).first()
    if (
        candidate.version_kind != "repair_candidate"
        or not isinstance(candidate.provenance_json, dict)
        or candidate.provenance_json.get("repair_id") != str(repair.id)
        or candidate.provenance_json.get("proposal_id") != str(repair.active_proposal_id)
        or candidate.provenance_json.get("base_version_id") != str(base.id)
        or repair.active_proposal_id is None
        or proposal is None
        or proposal.id != repair.active_proposal_id
        or candidate.graph_json != proposal.proposed_graph_json
    ):
        raise RepairError(409, "repair_changed", "Candidate no longer matches the immutable repair proposal and base.")
    result: dict[str, Any] = {}
    if payload.validation_id:
        validation = get_validation(repair, payload.validation_id, db)
        manifests = repair.pending_manifest_json or {}
        if (
            validation.candidate_version_id != candidate.id
            or str(validation.base_manifest_id) != str(manifests.get("base_manifest_id"))
            or str(validation.candidate_manifest_id) != str(manifests.get("candidate_manifest_id"))
        ):
            raise RepairError(409, "validation_not_adoptable", "Validation is not bound to this exact immutable candidate and manifest pair.")
        result = validation_result(db, validation, user_id)
    if payload.mode == "validated":
        passing = (
            result.get("complete") is True
            and result.get("classification") in {"improved", "validated_recovery", "already_satisfied"}
            and (result.get("passed") is True or result.get("adoptable") is True)
        )
        if not passing:
            raise RepairError(409, "validation_not_adoptable", "Complete passing paired evidence bound to this candidate is required.")
    else:
        reasons = adoption_reasons(result)
        expected_hash = content_hash(reasons)
        if payload.acknowledge_reasons_hash != expected_hash:
            raise RepairError(
                409, "repair_changed", "Unvalidated adoption reasons changed; review and acknowledge the current report.",
                acknowledge_reasons_hash=expected_hash,
            )

    # Adoption changes only the draft pointer/generation. The reviewed candidate
    # remains an immutable stored version; publish/deployment pointers stay put.
    changed = db.execute(
        update(models.Workflow)
        .where(
            models.Workflow.id == workflow.id,
            models.Workflow.draft_version_id == base.id,
            models.Workflow.draft_revision == payload.expected_draft_revision,
        )
        .values(draft_version_id=candidate.id, draft_revision=payload.expected_draft_revision + 1, updated_at=utcnow())
    ).rowcount
    if changed != 1:
        db.rollback()
        raise RepairError(409, "base_changed", "Draft CAS failed; refresh and rebase.")
    new_revision = payload.expected_draft_revision + 1
    _advance_repair(
        db, repair, state="adopted", adopted_at=utcnow(), adoption_mode=payload.mode,
        base_draft_revision=new_revision,
        selected_validation_id=payload.validation_id if payload.mode == "validated" else repair.selected_validation_id,
    )
    return {
        "repair_id": str(repair.id), "draft_version_id": str(candidate.id),
        "draft_revision": new_revision,
        "published_version_id": str(workflow.published_version_id) if workflow.published_version_id else None,
        "adoption_mode": payload.mode,
        "revision": repair.revision,
        "published_and_schedules_unchanged": True,
    }


@durable_operation("rebase", 200)
def rebase_repair(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.RebaseRepairRequest,
) -> dict[str, Any]:
    if repair.state in ACTIVE_REPAIR_STATES:
        raise RepairError(409, "operation_in_progress", "Cancel active work before rebasing.")
    if repair.state == "adopted":
        raise RepairError(409, "repair_changed", "An adopted repair is historical; open a new repair instead.")
    workflow = get_owned_workflow(db, repair.workflow_id, user_id)
    base = assert_current_base(
        db, workflow, base_version_id=payload.base_version_id,
        expected_revision=payload.expected_draft_revision,
    )
    _advance_repair(
        db, repair, base_version_id=base.id, base_graph_hash=content_hash(base.graph_json),
        base_draft_revision=payload.expected_draft_revision,
        active_context_id=None, active_proposal_id=None, candidate_version_id=None,
        selected_validation_id=None, pending_manifest_json=None, diagnosis_job_id=None,
        cancel_requested_at=None, state="context_required",
    )
    return serialize_repair(db, repair)


async def cancel_repair(
    db: Session,
    *,
    repair: RunRepair,
    user_id: UUID,
    payload: repair_schema.CancelRepairRequest,
    key: str,
) -> dict[str, Any]:
    terminal_status = "cancelled"
    diagnosis_terminal = False
    if payload.operation in {"diagnosis", "all"} and repair.diagnosis_job_id:
        now = utcnow()
        db.execute(
            update(models.BackgroundJob)
            .where(
                models.BackgroundJob.id == repair.diagnosis_job_id,
                models.BackgroundJob.user_id == user_id,
                models.BackgroundJob.status == "queued",
            )
            .values(status="cancelled", cancel_requested_at=now, completed_at=now)
        )
        db.execute(
            update(models.BackgroundJob)
            .where(
                models.BackgroundJob.id == repair.diagnosis_job_id,
                models.BackgroundJob.user_id == user_id,
                models.BackgroundJob.status.in_(["running", "cancel_requested"]),
            )
            .values(status="cancel_requested", cancel_requested_at=now)
        )
        job = db.get(models.BackgroundJob, repair.diagnosis_job_id)
        if job is not None:
            db.refresh(job)
        if job is not None and job.status == "failed":
            _settle_terminal_diagnosis(db, job)
            diagnosis_terminal = True
            terminal_status = "failed"
        elif job is not None and job.status in {"cancelled", "completed"} and repair.state in {"diagnosis_queued", "diagnosing", "cancelling"}:
            _advance_repair(db, repair, state="cancelled", cancel_requested_at=None)
            diagnosis_terminal = True
    if payload.operation in {"validation", "all"} and repair.selected_validation_id:
        validation = get_validation(repair, repair.selected_validation_id, db)
        function = _shared_function("release_engine", ("cancel_validation", "cancel_experiment"))
        result = await function(db=db, user_id=user_id, experiment_id=str(validation.experiment_id))
        if isinstance(result, dict) and result.get("status"):
            terminal_status = str(result["status"])
    if diagnosis_terminal:
        if repair.cancel_requested_at is not None:
            _advance_repair(db, repair, cancel_requested_at=None)
    else:
        _advance_repair(
            db, repair, cancel_requested_at=utcnow(),
            state="cancelling" if repair.state in ACTIVE_REPAIR_STATES else "cancelled",
        )
    body = {
        "repair_id": str(repair.id), "state": repair.state,
        "operation_status": terminal_status, "revision": repair.revision,
    }
    db.add(operation_receipt(
        db, user_id=user_id, repair_id=repair.id, operation="cancel", key=key,
        payload=payload.model_dump(mode="json"), result={"response": body}, http_status=202,
    ))
    db.commit()
    return body


# API serialization -----------------------------------------------------------


def serialize_context(context: RunRepairContext) -> dict[str, Any]:
    expires_at = context.content_expires_at
    expired = context.revoked_at is not None or (
        expires_at is not None and _as_utc(expires_at) <= utcnow()
    )
    # Compare a database-restored timestamp using the same UTC semantics across dialects.
    preview = context.redacted_bundle_json.get("selected_context", {}) if not expired else {}
    return {
        "context_id": str(context.id),
        "ordinal": context.ordinal,
        "context_hash": context.context_hash,
        "preview": preview,
        "evidence_index": context.evidence_index_json,
        "omissions": context.omissions_json,
        "provider": context.provider,
        "model": context.model,
        "consent": context.consent_json,
        "token_estimate": max(1, len(_json_bytes(preview)) // 4),
        "content_expires_at": expires_at.isoformat() if expires_at else None,
        "revoked_at": context.revoked_at.isoformat() if context.revoked_at else None,
    }


def serialize_proposal(proposal: RunRepairProposal, *, include_graph: bool = True) -> dict[str, Any]:
    return {
        "proposal_id": str(proposal.id),
        "ordinal": proposal.ordinal,
        "base_version_id": str(proposal.base_version_id) if proposal.base_version_id else None,
        "base_graph_hash": proposal.base_graph_hash,
        "origin": proposal.origin,
        "note": proposal.note,
        "diagnosis": proposal.diagnosis_json,
        "proposed_graph": proposal.proposed_graph_json if include_graph else None,
        "proposed_graph_hash": proposal.proposed_graph_hash,
        "diff": proposal.diff_json,
        "evidence_refs": proposal.evidence_refs_json,
        "dependency_diff": proposal.dependency_diff_json,
        "validation_errors": proposal.validation_errors_json,
        "created_at": proposal.created_at.isoformat() if proposal.created_at else None,
    }


def serialize_validation(validation: RunRepairValidation, result: dict[str, Any] | None = None) -> dict[str, Any]:
    reasons = adoption_reasons(result) if result is not None else []
    return {
        "validation_id": str(validation.id),
        "repair_id": str(validation.repair_id),
        "candidate_version_id": str(validation.candidate_version_id),
        "base_manifest_id": str(validation.base_manifest_id),
        "candidate_manifest_id": str(validation.candidate_manifest_id),
        "evaluation_snapshot_id": str(validation.evaluation_snapshot_id),
        "experiment_id": str(validation.experiment_id) if validation.experiment_id else None,
        "status": validation.status,
        "summary": validation.summary_json,
        "base_draft_revision": validation.base_draft_revision,
        "decision_policy": validation.decision_policy_json,
        "decision_policy_hash": validation.decision_policy_hash,
        "focal_case_id": str(validation.focal_case_id) if validation.focal_case_id else None,
        "created_at": validation.created_at.isoformat() if validation.created_at else None,
        "result": result,
        "acknowledge_reasons_hash": content_hash(reasons) if result is not None else None,
        "adoption": {
            "validated": bool(result and result.get("complete") is True and result.get("classification") in {"improved", "validated_recovery", "already_satisfied"} and (result.get("passed") is True or result.get("adoptable") is True)),
            "unvalidated_requires": reasons,
        },
    }


def serialize_repair(db: Session, repair: RunRepair, *, full: bool = True) -> dict[str, Any]:
    workflow = db.query(models.Workflow).filter(models.Workflow.id == repair.workflow_id).first()
    current = current_draft_version(db, workflow) if workflow else None
    base = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == repair.base_version_id).first()
    candidate = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == repair.candidate_version_id).first() if repair.candidate_version_id else None
    stale = bool(
        current is None
        or current.id != repair.base_version_id
        or draft_revision(workflow) != repair.base_draft_revision
        or base is None
        or content_hash(base.graph_json) != repair.base_graph_hash
        or content_hash(current.graph_json) != repair.base_graph_hash
    )
    job = db.query(models.BackgroundJob).filter(models.BackgroundJob.id == repair.diagnosis_job_id).first() if repair.diagnosis_job_id else None
    contexts = db.query(RunRepairContext).filter(RunRepairContext.repair_id == repair.id).order_by(RunRepairContext.ordinal).all()
    proposals = db.query(RunRepairProposal).filter(RunRepairProposal.repair_id == repair.id).order_by(RunRepairProposal.ordinal).all()
    validations = db.query(RunRepairValidation).filter(RunRepairValidation.repair_id == repair.id).order_by(RunRepairValidation.created_at).all()
    active_context = next((row for row in contexts if row.id == repair.active_context_id), None)
    active_proposal = next((row for row in proposals if row.id == repair.active_proposal_id), None)
    selected = next((row for row in validations if row.id == repair.selected_validation_id), None)
    source_run = get_owned_run(db, repair.source_run_id, repair.user_id) if repair.source_run_id else None
    result = {
        "id": str(repair.id), "repair_id": str(repair.id),
        "workflow_id": str(repair.workflow_id), "source_run_id": str(repair.source_run_id) if repair.source_run_id else None,
        "source": repair.source_summary_json,
        "base_version_id": str(repair.base_version_id),
        "base_version_number": base.version_number if base else None,
        "base_graph_hash": repair.base_graph_hash,
        "base_draft_revision": repair.base_draft_revision,
        "current_draft_version_id": str(current.id) if current else None,
        "current_draft_revision": draft_revision(workflow) if workflow else None,
        "published_version_id": str(workflow.published_version_id) if workflow and workflow.published_version_id else None,
        "revision": repair.revision, "state": repair.state, "base_stale": stale,
        "candidate_version_id": str(repair.candidate_version_id) if repair.candidate_version_id else None,
        "candidate_version_number": candidate.version_number if candidate else None,
        "candidate_version_kind": "repair_candidate" if candidate else None,
        "draft_version_id": str(current.id) if current else None,
        "active_context_id": str(repair.active_context_id) if repair.active_context_id else None,
        "active_proposal_id": str(repair.active_proposal_id) if repair.active_proposal_id else None,
        "selected_validation_id": str(repair.selected_validation_id) if repair.selected_validation_id else None,
        "adopted_at": repair.adopted_at.isoformat() if repair.adopted_at else None,
        "adoption_mode": repair.adoption_mode,
        "created_at": repair.created_at.isoformat() if repair.created_at else None,
        "updated_at": repair.updated_at.isoformat() if repair.updated_at else None,
        "expires_at": repair.expires_at.isoformat() if repair.expires_at else None,
        "capabilities": {
            "no_live_changes": True,
            "manual_proposal": repair.state not in ACTIVE_REPAIR_STATES and repair.state != "adopted",
            "assist_diagnosis": bool(settings.google_api_key) and active_context is not None,
            "candidate": active_proposal is not None and not stale and repair.state not in ACTIVE_REPAIR_STATES,
            "validation": candidate is not None and bool(repair.pending_manifest_json) and not stale,
            "adopt": candidate is not None and not stale and repair.state not in ACTIVE_REPAIR_STATES,
            "rebase": repair.state not in ACTIVE_REPAIR_STATES and repair.state != "adopted",
        },
        "limits": {"context_max_bytes": CONTEXT_MAX_BYTES, "context_max_nodes": 50, "instruction_max_chars": 4000, "graph_max_bytes": GRAPH_MAX_BYTES},
        "context_inventory": _inventory(repair, source_run, base) if source_run and base else {"unavailable": "source or base evidence content unavailable"},
        "active_context": serialize_context(active_context) if active_context else None,
        "active_proposal": serialize_proposal(active_proposal) if active_proposal else None,
        "base_version": {"id": str(base.id), "workflow_id": str(base.workflow_id), "version_number": base.version_number, "graph_json": base.graph_json, "created_at": base.created_at.isoformat()} if base else None,
        "candidate_version": {"id": str(candidate.id), "workflow_id": str(candidate.workflow_id), "version_number": candidate.version_number, "graph_json": candidate.graph_json, "created_at": candidate.created_at.isoformat()} if candidate else None,
        "manifests": repair.pending_manifest_json,
        "contexts": [serialize_context(row) for row in contexts] if full else [],
        "proposals": [serialize_proposal(row, include_graph=full) for row in proposals],
        "validations": [serialize_validation(row) for row in validations],
        "job": {"id": str(job.id), "status": job.status, "error": job.error, "result": job.result_json} if job else None,
    }
    return result


def _repair(db: Session, user_id: UUID, repair_id: UUID) -> models.RunRepair:
    repair = (
        db.query(models.RunRepair)
        .filter(models.RunRepair.id == repair_id, models.RunRepair.user_id == user_id)
        .first()
    )
    if repair is None:
        raise HTTPException(status_code=404, detail="Repair not found")
    return repair


def require_current_base(db: Session, repair: models.RunRepair) -> None:
    workflow = models.Workflow
    matched = db.execute(update(workflow).where(
        workflow.id == repair.workflow_id, workflow.user_id == repair.user_id,
        workflow.draft_revision == repair.base_draft_revision,
        workflow.draft_version_id == repair.base_version_id,
    ).values(draft_revision=workflow.draft_revision)).rowcount
    if matched != 1:
        raise HTTPException(409, {"code": "base_changed", "message": "The saved draft changed. Open a new repair."})
    db.refresh(repair)
    if repair.state == "evidence_erased":
        raise HTTPException(409, {"code": "evidence_erased"})


def _open_remote_repair(db: Session, *, user_id: UUID, source_run_id: UUID) -> models.RunRepair:
    run = _owned_run(db, user_id, source_run_id)
    version = run.version
    workflow = version.workflow
    draft = authoring_version(db, workflow)
    if draft is None:
        raise HTTPException(status_code=409, detail="Workflow has no draft")
    repair = models.RunRepair(
        user_id=user_id,
        workflow_id=workflow.id,
        source_run_id=run.id,
        base_version_id=draft.id,
        base_graph_hash=draft.graph_hash or graph_hash(draft.graph_json),
        base_draft_revision=int(workflow.draft_revision or 0),
        state="open",
    )
    db.add(repair)
    db.flush()
    return repair


def record_context(
    db: Session,
    repair: models.RunRepair,
    *,
    consent: list[str],
    bundle_hash: str | None = None,
) -> models.RunRepairContext:
    require_current_base(db, repair)
    if not bundle_hash and not {"input", "output"}.issubset(consent):
        raise HTTPException(status_code=422, detail="Consent must include input and output")
    db.expire_all()
    bundle = context_inventory(db, repair, consent) if bundle_hash else {}
    if bundle_hash and bundle_hash != bundle["bundle_hash"]:
        raise HTTPException(409, {"code": "context_changed"})
    ordinal = (
        db.query(models.RunRepairContext)
        .filter(models.RunRepairContext.repair_id == repair.id)
        .count()
    )
    context = models.RunRepairContext(
        repair_id=repair.id,
        ordinal=ordinal + 1,
        redacted_bundle_json=bundle,
        consent_json={"categories": sorted(set(consent)), "bundle_hash": bundle_hash},
    )
    db.add(context)
    if repair.state == "open":
        repair.state = "context_ready"
    db.flush()
    return context


def add_proposal(
    db: Session,
    repair: models.RunRepair,
    *,
    graph: dict,
    origin: str,
    diagnosis: dict | None = None,
) -> models.RunRepairProposal:
    if repair.state not in {"open", "context_ready", "proposed", "candidate"}:
        raise HTTPException(status_code=409, detail="Open a new repair to revise this candidate")
    require_current_base(db, repair)
    base = db.get(models.WorkflowVersion, repair.base_version_id)
    review_graph(base.graph_json, graph, db=db, owner_id=repair.user_id)
    try:
        validate_workflow_graph(graph)
        validate_mcp_tool_bindings(graph, db, repair.user_id)
    except GraphValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    ordinal = (
        db.query(models.RunRepairProposal)
        .filter(models.RunRepairProposal.repair_id == repair.id)
        .count()
    )
    proposal = models.RunRepairProposal(
        repair_id=repair.id,
        ordinal=ordinal + 1,
        origin=origin,
        diagnosis_json=diagnosis,
        proposed_graph_json=graph,
        proposed_graph_hash=graph_hash(graph),
    )
    db.add(proposal)
    repair.state = "proposed"
    db.flush()
    return proposal


def _create_remote_candidate(db: Session, repair: models.RunRepair, *, proposal_id: UUID | None = None) -> models.WorkflowVersion:
    require_current_base(db, repair)
    proposal = (
        db.query(models.RunRepairProposal)
        .filter(models.RunRepairProposal.repair_id == repair.id)
        .order_by(models.RunRepairProposal.ordinal.desc())
        .first()
    )
    if proposal is None or not proposal.proposed_graph_json:
        raise HTTPException(status_code=409, detail="Repair has no proposal")
    if proposal_id is not None and proposal.id != proposal_id:
        raise HTTPException(409, {"code": "proposal_changed"})
    if repair.state == "candidate" and repair.candidate_version_id:
        return db.get(models.WorkflowVersion, repair.candidate_version_id)
    if repair.state != "proposed":
        raise HTTPException(409, {"code": "proposal_unavailable"})
    base = db.get(models.WorkflowVersion, repair.base_version_id)
    review_graph(base.graph_json, proposal.proposed_graph_json, db=db, owner_id=repair.user_id)
    resolve_evidence_prompts(db, repair.user_id, proposal.proposed_graph_json)
    workflow = db.get(models.Workflow, repair.workflow_id)
    if workflow is None:
        raise HTTPException(status_code=404, detail="Workflow not found")
    draft_before = workflow.draft_version_id
    revision_before = workflow.draft_revision
    published_before = workflow.published_version_id
    version = append_repair_candidate(db, workflow, proposal.proposed_graph_json)
    if workflow.draft_version_id != draft_before or workflow.draft_revision != revision_before:
        raise RuntimeError("repair candidate moved the draft")
    if workflow.published_version_id != published_before:
        raise RuntimeError("repair candidate published the workflow")
    repair.candidate_version_id = version.id
    repair.state = "candidate"
    db.flush()
    return version


def _manifest_values(db: Session, workflow: models.Workflow, version: models.WorkflowVersion) -> tuple[dict, str]:
    resolved_graph = resolve_evidence_prompts(db, workflow.user_id, version.graph_json)
    dependencies = []
    for node in version.graph_json.get("nodes", []):
        data = node.get("data") or {}
        bindings = [data, *(ref for ref in data.get("tools", []) or [] if isinstance(ref, dict) and ref.get("kind") == "mcp")]
        for binding in bindings:
            identity, name = binding.get("credentialId"), binding.get("credentialName")
            if identity or name:
                try:
                    credential = get_user_credential(db, workflow.user_id, UUID(str(identity)) if identity else None, name)
                except ValueError:
                    credential = None
                if credential is None:
                    raise HTTPException(404, {"code": "credential_not_found"})
                dependencies.append((str(credential.id), credential.execution_generation, graph_hash(credential.mcp_tool_cache or {})))
        if data.get("kbSource") == "library":
            try:
                library = db.get(models.KnowledgeBase, UUID(str(data.get("knowledgeBaseId"))))
            except ValueError:
                library = None
            if library is None or library.user_id != workflow.user_id:
                raise HTTPException(404, {"code": "knowledge_base_not_found"})
            if library.active_revision_id:
                assert_revision_allowed(db, revision_id=library.active_revision_id, knowledge_base_id=library.id)
            dependencies.append((str(library.id), str(library.active_revision_id), library.access_generation))
    return resolved_graph, graph_hash({
        "version": str(version.id), "graph": graph_hash(version.graph_json),
        "resolved_graph": graph_hash(resolved_graph), "dependencies": dependencies,
        "knowledge": str(workflow.active_knowledge_revision_id),
        "knowledge_access": workflow.knowledge_access_generation,
    })


def _manifest(db: Session, workflow: models.Workflow, version: models.WorkflowVersion) -> models.ExecutionManifest:
    resolved_graph, content_hash = _manifest_values(db, workflow, version)
    manifest = models.ExecutionManifest(
        user_id=workflow.user_id,
        workflow_id=workflow.id,
        workflow_version_id=version.id,
        graph_hash=version.graph_hash or graph_hash(version.graph_json),
        content_hash=content_hash,
        knowledge_revision_id=workflow.active_knowledge_revision_id,
        resolved_graph_json=resolved_graph,
    )
    db.add(manifest)
    db.flush()
    return manifest


def dependencies_current(db: Session, validation: models.RunRepairValidation, workflow: models.Workflow) -> bool:
    try:
        for manifest_id in (validation.base_manifest_id, validation.candidate_manifest_id):
            manifest = db.get(models.ExecutionManifest, manifest_id)
            if manifest is None or manifest.workflow_id != workflow.id or manifest.user_id != workflow.user_id:
                return False
            version = db.get(models.WorkflowVersion, manifest.workflow_version_id)
            if version is None or version.workflow_id != workflow.id:
                return False
            if _manifest_values(db, workflow, version)[1] != manifest.content_hash:
                return False
    except (HTTPException, KnowledgeAccessDenied):
        return False
    return validation_sources_allowed(db, validation)


def _default_runner(_version: models.WorkflowVersion, _text: str) -> str:
    raise ExecutionDeferred()


def assert_manifest_sources_allowed(db: Session, *manifests: models.ExecutionManifest) -> None:
    for workflow_id, revision_id in {(m.workflow_id, m.knowledge_revision_id) for m in manifests if m is not None}:
        if revision_id is not None:
            assert_revision_allowed(db, revision_id=revision_id, workflow_id=workflow_id)


@dataclass
class EvidenceAttempt:
    evaluation_snapshot_id: UUID
    base_manifest_id: UUID
    candidate_manifest_id: UUID
    created_at: datetime
    summary_json: dict
    status: str = "pending"


def validation_sources_allowed(db: Session, validation: models.RunRepairValidation | EvidenceAttempt) -> bool:
    try:
        assert_manifest_sources_allowed(
            db, db.get(models.ExecutionManifest, validation.base_manifest_id),
            db.get(models.ExecutionManifest, validation.candidate_manifest_id),
        )
    except KnowledgeAccessDenied:
        return False
    return True


def execute_graph_text(
    version: models.WorkflowVersion, text: str, *,
    fixture: FixtureReplay | FixtureCapture | None = None, timeout_seconds: float = 20,
    session_history: list[dict] | None = None,
    model_budget: ModelValidationBudget | None = None,
) -> str:
    """Run one workflow version and return its final output.

    Repair validation uses this for both the base graph and the candidate.
    It does not publish, and it does not write a workflow run.
    """
    if _blocked_nodes(version.graph_json, fixtures=fixture is not None, allow_models=model_budget is not None):
        raise ExecutionDeferred()

    import asyncio

    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    from app.services.compiler import compile_workflow
    from app.services.executor import _resolve_node_id
    from app.services.workflow_context import WorkflowContext

    from app.db.database import SessionLocal

    db = SessionLocal()
    try:
        workflow = db.get(models.Workflow, version.workflow_id)
        user_id = str(workflow.user_id) if workflow is not None else None
    finally:
        db.close()

    async def _run() -> str:
        context = WorkflowContext.from_input(text)
        context.set_session_history(session_history)
        context_ref = context.to_dict()
        if model_budget is not None:
            context_ref["_evaluation_model_config"] = model_budget.arm_config(min(timeout_seconds, 20))
        if fixture is not None:
            context_ref["_evaluation_fixture_replay"] = fixture
        # Same bindings execute_run stamps before the first node. Without
        # them a workflow knowledge node reads an empty corpus.
        context_ref["_workflow_id"] = str(version.workflow_id)
        if user_id is not None:
            context_ref["_user_id"] = user_id
        compiled, metadata, author_lookup = compile_workflow(
            version.graph_json, context_ref=context_ref
        )
        runner = Runner(
            app_name="aegis-repair",
            node=compiled,
            session_service=InMemorySessionService(),
            auto_create_session=True,
        )
        final_output: str | None = None
        errors: set[str] = set()
        async for event in runner.run_async(
            user_id="aegis-repair-user",
            session_id=str(uuid4()),
            new_message=types.Content(parts=[types.Part(text=text)]),
        ):
            if error_code := getattr(event, "error_code", None):
                errors.add(error_code)
            output = getattr(event, "output", None)
            if output is None:
                output = getattr(event, "content", None)
            if output is None:
                continue
            node_path = getattr(getattr(event, "node_info", None), "path", None)
            node_id = _resolve_node_id(
                getattr(event, "author", None), metadata, author_lookup, node_path
            )
            rendered: str | None = None
            if hasattr(output, "parts"):
                parts = [part.text for part in output.parts if getattr(part, "text", None) is not None]
                if parts:
                    rendered = "\n".join(parts)
            elif isinstance(output, str):
                rendered = output
            if rendered is not None and node_id and metadata[node_id]["type"] == "end":
                final_output = rendered
        if final_output is not None:
            return final_output
        if errors == {WorkflowInputError.__name__}:
            raise WorkflowInputError()
        raise ExecutionDeferred()

    try:
        result = asyncio.run(asyncio.wait_for(_run(), timeout=min(timeout_seconds, 20)))
    finally:
        if model_budget is not None and model_budget.exhausted:
            raise ModelBudgetExceeded() from None
    if fixture is not None:
        fixture.require_complete()
    return result


def _check_budget(
    budget: ExactBudget | None, versions: tuple[models.WorkflowVersion, ...], *, fixtures: bool,
) -> ExactBudget | None:
    uses_models = any(_has_model_nodes(version.graph_json) for version in versions)
    if budget is not None and budget.max_total_cost_usd is not None and (
        uses_models or any(_blocked_nodes(version.graph_json, fixtures=fixtures) for version in versions)
    ):
        raise HTTPException(422, {"code": "cost_estimate_unavailable"})
    if uses_models and budget is None:
        return ExactBudget(max_total_tokens=MODEL_TOKEN_LIMIT)
    return budget


def prepare_validation(
    db: Session,
    repair: models.RunRepair,
    *,
    expected_output: str | None,
    dataset_id: UUID | None = None,
    dataset_revision: int | None = None,
    fixture_set_id: UUID | None = None,
    budget: ExactBudget | None = None,
    history_hash: str | None = None,
    evaluator: Evaluator = "exact",
    mode: ComparisonMode = "paired",
) -> models.RunRepairValidation:
    require_current_base(db, repair)
    if repair.candidate_version_id is None:
        raise HTTPException(status_code=409, detail="Repair has no candidate")
    if db.query(models.RunRepairValidation.id).filter(
        models.RunRepairValidation.repair_id == repair.id,
        models.RunRepairValidation.status.in_(["queued", "running"]),
    ).first():
        raise HTTPException(409, {"code": "validation_active"})
    if repair.state not in {"context_ready", "proposed", "candidate", "validated"}:
        raise HTTPException(status_code=409, detail="Record consent before validation")
    run = db.get(models.WorkflowRun, repair.source_run_id) if repair.source_run_id else None
    workflow = db.get(models.Workflow, repair.workflow_id)
    base = db.get(models.WorkflowVersion, repair.base_version_id)
    candidate = db.get(models.WorkflowVersion, repair.candidate_version_id)
    if workflow is None or base is None or candidate is None or run is None:
        raise HTTPException(status_code=409, detail="Repair evidence is incomplete")
    fixture_set = get_set(
        db, fixture_set_id=fixture_set_id, workflow_id=workflow.id, user_id=repair.user_id,
    ) if fixture_set_id else None
    budget = _check_budget(budget, (base, candidate), fixtures=fixture_set is not None)
    snapshot, _ = freeze_exact_cases(
        db, run=run, workflow=workflow, expected_output=expected_output,
        dataset_id=dataset_id, dataset_revision=dataset_revision, fixture_set=fixture_set, budget=budget,
        history_hash=history_hash, evaluator=evaluator, mode=mode,
    )
    base_manifest = _manifest(db, workflow, base)
    candidate_manifest = _manifest(db, workflow, candidate)
    validation = models.RunRepairValidation(
        repair_id=repair.id,
        candidate_version_id=candidate.id,
        base_manifest_id=base_manifest.id,
        candidate_manifest_id=candidate_manifest.id,
        evaluation_snapshot_id=snapshot.id,
        status="queued",
        summary_json={"publishable": False, "comparison_policy": POLICY, "cases": []},
        created_at=datetime.now(timezone.utc),
    )
    db.add(validation)
    repair.state = "validated"
    db.flush()
    return validation


def release_versions(
    db: Session, repair: models.RunRepair, *, lock: bool = False,
) -> tuple[models.Workflow, models.WorkflowVersion, models.WorkflowVersion]:
    """The workflow, its published baseline (the draft itself on a first release), and the current draft."""
    query = db.query(models.Workflow).filter_by(id=repair.workflow_id, user_id=repair.user_id)
    workflow = (query.with_for_update() if lock else query).first()
    if (
        workflow is None or repair.state != "adopted" or not repair.candidate_version_id
    ):
        raise HTTPException(409, {"code": "adopted_draft_required"})
    adopted = db.get(models.WorkflowVersion, repair.candidate_version_id)
    candidate = authoring_version(db, workflow)
    base = db.get(models.WorkflowVersion, workflow.published_version_id) if workflow.published_version_id else candidate
    if candidate is None or base is None or adopted is None or candidate.version_number < adopted.version_number:
        raise HTTPException(409, {"code": "release_version_unavailable"})
    return workflow, base, candidate


def prepare_release_check(
    db: Session, repair: models.RunRepair, *, dataset_id: UUID, dataset_revision: int,
    fixture_set_id: UUID | None = None, budget: ExactBudget | None = None,
) -> models.RunRepairValidation:
    workflow, base, candidate = release_versions(db, repair, lock=True)
    fixture_set = get_set(
        db, fixture_set_id=fixture_set_id, workflow_id=workflow.id, user_id=repair.user_id,
    ) if fixture_set_id else None
    budget = _check_budget(budget, (base, candidate), fixtures=fixture_set is not None)
    binding = {
        "policy": "repair_release_exact_v1",
        "draft_revision": workflow.draft_revision,
        "published_version_id": str(workflow.published_version_id) if workflow.published_version_id else None,
        "first_release": workflow.published_version_id is None,
    }
    snapshot, _ = freeze_exact_cases(
        db, run=None, workflow=workflow, expected_output=None, dataset_id=dataset_id,
        dataset_revision=dataset_revision, purpose="release_check", release_binding=binding,
        fixture_set=fixture_set, budget=budget,
    )
    validation = models.RunRepairValidation(
        repair_id=repair.id, candidate_version_id=candidate.id,
        base_manifest_id=_manifest(db, workflow, base).id, candidate_manifest_id=_manifest(db, workflow, candidate).id,
        evaluation_snapshot_id=snapshot.id, status="queued",
        summary_json={"purpose": "release_check", "publishable": False, "cases": []},
        created_at=datetime.now(timezone.utc),
    )
    db.add(validation)
    db.flush()
    return validation


def _needs_release_check(db: Session, workflow: models.Workflow, version: models.WorkflowVersion) -> bool:
    adopted = db.query(models.RunRepair.id).join(
        models.WorkflowVersion, models.WorkflowVersion.id == models.RunRepair.candidate_version_id,
    ).filter(
        models.RunRepair.workflow_id == workflow.id, models.RunRepair.adopted_at.is_not(None),
        models.WorkflowVersion.version_number <= version.version_number,
    ).first()
    return version.version_kind == "repair_candidate" or adopted is not None


def release_check_problem(
    db: Session, workflow: models.Workflow, version: models.WorkflowVersion,
    check: models.RunRepairValidation | None,
) -> str | None:
    """Why this check cannot authorize publishing this version, or None when it can."""
    repair = db.get(models.RunRepair, check.repair_id) if check else None
    if not check or not repair or repair.workflow_id != workflow.id or repair.user_id != workflow.user_id:
        return "check_missing"
    snapshot = db.get(models.EvaluationSnapshot, check.evaluation_snapshot_id)
    plan = snapshot.plan_json or {} if snapshot else {}
    binding = plan.get("release_binding", {})
    if (
        repair.state != "adopted" or not snapshot or snapshot.user_id != workflow.user_id
        or plan.get("content_unavailable") or plan.get("purpose") != "release_check"
        or binding.get("policy") != "repair_release_exact_v1"
    ):
        return "check_missing"
    if (
        check.candidate_version_id != version.id or workflow.draft_version_id != version.id
        or binding.get("draft_revision") != workflow.draft_revision
    ):
        return "draft_changed"
    if check.status != "passed":
        return "check_not_passed"
    created = check.created_at.replace(tzinfo=timezone.utc) if check.created_at.tzinfo is None else check.created_at
    if datetime.now(timezone.utc) - created > timedelta(days=1):
        return "check_expired"
    if binding.get("published_version_id") != (
        str(workflow.published_version_id) if workflow.published_version_id else None
    ):
        return "published_version_changed"
    if not dependencies_current(db, check, workflow):
        return "dependencies_changed"
    dataset = db.get(models.Dataset, snapshot.dataset_id)
    if dataset is None or dataset.user_id != workflow.user_id or dataset.revision != snapshot.dataset_revision:
        return "dataset_changed"
    return None


def require_release_check(
    db: Session, workflow: models.Workflow, version: models.WorkflowVersion, check_id: UUID | None,
) -> None:
    if not _needs_release_check(db, workflow, version):
        return
    check = db.get(models.RunRepairValidation, check_id) if check_id else None
    if problem := release_check_problem(db, workflow, version, check):
        raise HTTPException(409, {"code": "release_check_required", "reason": problem})


def _release_checks(db: Session, workflow: models.Workflow):
    rows = db.query(models.RunRepairValidation).join(
        models.RunRepair, models.RunRepair.id == models.RunRepairValidation.repair_id,
    ).filter(
        models.RunRepair.workflow_id == workflow.id, models.RunRepair.state == "adopted",
    ).order_by(models.RunRepairValidation.created_at.desc(), models.RunRepairValidation.id.desc())
    for row in rows:
        snapshot = db.get(models.EvaluationSnapshot, row.evaluation_snapshot_id)
        if snapshot is not None and (snapshot.plan_json or {}).get("purpose") == "release_check":
            yield row


def release_status(db: Session, workflow: models.Workflow, version: models.WorkflowVersion) -> dict:
    """Whether publishing this version needs a check, and where the user can get one."""
    required = _needs_release_check(db, workflow, version)
    is_draft = workflow.draft_version_id == version.id
    repair = passing = None
    if required:
        repairs = db.query(models.RunRepair).filter_by(workflow_id=workflow.id, user_id=workflow.user_id)
        repair = repairs.join(
            models.WorkflowVersion, models.WorkflowVersion.id == models.RunRepair.candidate_version_id,
        ).filter(
            models.RunRepair.state == "adopted", models.WorkflowVersion.version_number <= version.version_number,
        ).order_by(models.RunRepair.adopted_at.desc()).first()
        if not is_draft:
            # Only the draft can be checked, so an unadopted candidate leads to its own repair.
            repair = repairs.filter_by(candidate_version_id=version.id).first() or repair
        passing = next((
            row for row in _release_checks(db, workflow)
            if release_check_problem(db, workflow, version, row) is None
        ), None)
    return {
        "required": required, "version_id": str(version.id), "version_number": version.version_number,
        "is_current_draft": is_draft, "is_published": workflow.published_version_id == version.id,
        "repair_id": str(repair.id) if repair else None,
        "repair_adopted": repair is not None and repair.state == "adopted",
        "passing_check_id": str(passing.id) if passing else None,
    }


def repair_release(db: Session, repair: models.RunRepair) -> dict | None:
    """Release state for an adopted repair. It describes the current draft, not the adopted candidate."""
    try:
        workflow, base, draft = release_versions(db, repair)
    except HTTPException:
        return None
    latest = next((row for row in _release_checks(db, workflow) if row.repair_id == repair.id), None)
    return {
        **release_status(db, workflow, draft),
        **check_requirements({"candidate": draft} if base.id == draft.id else {"base": base, "candidate": draft}),
        "latest_check_id": str(latest.id) if latest else None,
        "latest_check_problem": release_check_problem(db, workflow, draft, latest) if latest else None,
    }


def capture_fixture_requests(
    db: Session, repair: models.RunRepair, *, purpose: str, dataset_id: UUID | None,
    dataset_revision: int | None, records: list[FixtureRecord], expected_output: str | None = None,
    evaluator: Evaluator = "exact", history_hash: str | None = None,
) -> dict:
    """List the external requests a check would make, without sending or storing any of them."""
    run = None
    if purpose == "release_check":
        history_hash = None
        workflow, base, candidate = release_versions(db, repair)
        versions = {"base": base, "candidate": candidate} if workflow.published_version_id else {"candidate": candidate}
    else:
        require_current_base(db, repair)
        workflow = db.get(models.Workflow, repair.workflow_id)
        run = db.get(models.WorkflowRun, repair.source_run_id) if repair.source_run_id else None
        base = db.get(models.WorkflowVersion, repair.base_version_id)
        candidate = db.get(models.WorkflowVersion, repair.candidate_version_id) if repair.candidate_version_id else None
        if run is None or base is None or candidate is None:
            raise HTTPException(status_code=409, detail="Repair evidence is incomplete")
        versions = {"base": base, "candidate": candidate}
    if blocked := blocked_steps(versions, fixtures=True):
        raise HTTPException(409, {"code": "unsafe_graph", "blocked_steps": blocked})
    cases, _ = collect_cases(
        db, run=run, workflow=workflow, expected_output=expected_output, dataset_id=dataset_id,
        dataset_revision=dataset_revision, evaluator=evaluator, history_hash=history_hash,
    )
    frozen = {arm: models.WorkflowVersion(
        id=version.id, workflow_id=version.workflow_id,
        graph_json=deepcopy(resolve_evidence_prompts(db, workflow.user_id, version.graph_json)),
    ) for arm, version in versions.items()}
    # Drop the row locks before running. Nothing below reads this session.
    db.rollback()

    budget = ModelValidationBudget(MODEL_TOKEN_LIMIT) if any(
        _has_model_nodes(version.graph_json) for version in frozen.values()
    ) else None
    deadline = monotonic() + CAPTURE_TIMEOUT_SECONDS
    calls, unfinished, stopped = [], [], None
    for ordinal, (_, _, case, metadata) in enumerate(cases, start=1):
        for arm, version in frozen.items():
            capture = FixtureCapture(records, ordinal, case["input"], arm)
            try:
                if deadline <= monotonic():
                    raise TimeoutError()
                execute_graph_text(
                    version, case["input"], fixture=capture, timeout_seconds=deadline - monotonic(),
                    session_history=deepcopy(metadata.get("session_history")) or None, model_budget=budget,
                )
            except TimeoutError:
                stopped = "timeout"
            except ModelBudgetExceeded:
                stopped = "token_budget_exceeded"
            except Exception:
                # A placeholder answer can break a later step. Answering and refreshing gets further.
                unfinished.append({"case_ordinal": ordinal, "arm": arm})
            calls.extend(dict(call, input=case["input"]) for call in capture.calls)
            if stopped:
                return {"calls": calls, "unfinished": unfinished, "stopped": stopped}
    return {"calls": calls, "unfinished": unfinished, "stopped": None}


def execute_validation(
    db: Session, validation: models.RunRepairValidation | EvidenceAttempt, *,
    runner: ArmRunner | None = None,
    checkpoint: Callable[[str, dict], None] | None = None,
) -> models.RunRepairValidation | EvidenceAttempt:
    snapshot = db.get(models.EvaluationSnapshot, validation.evaluation_snapshot_id)
    items = db.query(models.EvaluationSnapshotItem).filter_by(snapshot_id=snapshot.id).order_by(
        models.EvaluationSnapshotItem.ordinal,
    ).all()
    manifests = {
        "base": db.get(models.ExecutionManifest, validation.base_manifest_id),
        "candidate": db.get(models.ExecutionManifest, validation.candidate_manifest_id),
    }
    # Rehydrate only the frozen graph and execution identity for each arm.
    versions = {
        arm: models.WorkflowVersion(
            id=manifest.workflow_version_id, workflow_id=manifest.workflow_id,
            graph_json=manifest.resolved_graph_json,
            version_number=db.query(models.WorkflowVersion.version_number).filter_by(
                id=manifest.workflow_version_id,
            ).scalar(),
        ) for arm, manifest in manifests.items()
    }
    execute = runner or _default_runner
    cases = list(validation.summary_json.get("cases", []))
    plan = snapshot.plan_json
    budget = ExactBudget.model_validate(plan.get("budget", {}))
    created_at = validation.created_at
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    deadline = created_at + timedelta(seconds=budget.timeout_seconds)

    def remaining_seconds() -> float:
        remaining = (deadline - datetime.now(timezone.utc)).total_seconds()
        if remaining <= 0:
            raise TimeoutError()
        return remaining

    fixture_set = None
    if plan["fixture_set_id"] and not plan.get("content_unavailable"):
        try:
            fixture_set = get_set(
                db, fixture_set_id=UUID(plan["fixture_set_id"]), workflow_id=snapshot.workflow_id, user_id=snapshot.user_id,
            )
        except HTTPException:
            pass
    uses_models = any(_has_model_nodes(version.graph_json) for version in versions.values())
    model_budget = ModelValidationBudget(
        budget.max_total_tokens, validation.summary_json.get("budget", {}).get("reserved_tokens", 0),
    ) if uses_models and plan.get("purpose") in MODEL_CHECK_PURPOSES else None

    def budget_report() -> dict:
        return {
            **budget.model_dump(),
            "reserved_tokens": model_budget.reserved if model_budget else 0,
            "consumed_tokens": None if model_budget else 0,
            "consumed_cost_usd": None if model_budget else 0,
        }

    blocked = {
        arm: _blocked_nodes(version.graph_json, fixtures=fixture_set is not None, allow_models=model_budget is not None)
        for arm, version in versions.items()
    }
    _, summary = reduce_exact_pairs(plan, cases, planned=snapshot.item_count)
    status = "incomplete"
    if plan.get("content_unavailable") or (plan["fixture_set_id"] and fixture_set is None):
        summary = {"reason": "evidence_erased", "content_unavailable": True}
    elif not validation_sources_allowed(db, validation):
        summary = {"reason": "source_revoked", "content_unavailable": True}
    elif any(blocked.values()):
        arms = versions if versions["base"].id != versions["candidate"].id else {"candidate": versions["candidate"]}
        summary.update(
            reason="unsafe_graph", blocked_nodes=blocked,
            blocked_steps=blocked_steps(arms, fixtures=fixture_set is not None),
        )
    elif fixture_set and fixture_set.content_hash != plan["fixture_hash"]:
        summary["reason"] = "fixture_changed"
    elif plan["evaluator"] == "exact" and any(item.expected_output is None for item in items):
        summary["reason"] = "expected_output_missing"
    elif validation.summary_json.get("in_flight_case") is not None:
        summary["reason"] = "uncertain_execution"
    else:
        status = "running"
        for item in items[len(cases):]:
            if checkpoint:
                checkpoint("running", dict(summary, in_flight_case=item.ordinal, budget=budget_report()))
            first_release = plan.get("release_binding", {}).get("first_release", False)
            order = ["candidate"] if first_release else ["base", "candidate"] if item.ordinal % 2 else ["candidate", "base"]
            outputs = {"base": None} if first_release else {}
            try:
                for arm in order:
                    if checkpoint:
                        checkpoint("running", dict(summary, in_flight_case=item.ordinal, in_flight_arm=arm, budget=budget_report()))
                    assert_manifest_sources_allowed(db, *manifests.values())
                    remaining = remaining_seconds()
                    options = {"timeout_seconds": remaining} if execute is execute_graph_text else {}
                    if execute is execute_graph_text and model_budget is not None:
                        options["model_budget"] = model_budget
                    if history := (item.case_metadata_json or {}).get("session_history"):
                        options["session_history"] = deepcopy(history)
                    fixture = FixtureReplay(fixture_set.records_json, item.ordinal, item.input_text, arm) if fixture_set else None
                    if fixture is not None:
                        options["fixture"] = fixture
                    try:
                        outputs[arm] = execute(versions[arm], item.input_text, **options)
                        if not isinstance(outputs[arm], str):
                            raise ExecutionDeferred()
                    except WorkflowInputError:
                        outputs[arm] = None
                    if fixture is not None:
                        fixture.require_complete()
                    remaining_seconds()
                    assert_manifest_sources_allowed(db, *manifests.values())
                pair = score_pair(plan, item, outputs, order)
            except KnowledgeAccessDenied:
                status, summary = "incomplete", {"reason": "source_revoked", "content_unavailable": True}
                break
            except TimeoutError:
                status, summary["reason"] = "incomplete", "timeout"
                break
            except ModelBudgetExceeded:
                status, summary["reason"] = "incomplete", "token_budget_exceeded"
                break
            except FixtureMismatch:
                status, summary["reason"] = "incomplete", "fixture_mismatch"
                summary["fixture_mismatch"] = {
                    "case_ordinal": item.ordinal, "arm": arm, "node_id": fixture.mismatched_node,
                }
                break
            except ExecutionDeferred:
                status, summary["reason"] = "incomplete", "execution_deferred"
                break
            except Exception:
                status, summary["reason"] = "incomplete", "execution_failed"
                break
            cases.append(pair)
            status, summary = reduce_exact_pairs(plan, cases, planned=snapshot.item_count)
            if checkpoint:
                checkpoint("running", dict(summary, budget=budget_report()))
    if not summary.get("content_unavailable") and not any(blocked.values()):
        summary["budget"] = budget_report()
    if checkpoint:
        checkpoint(status, summary)
    else:
        validation.status = status
        validation.summary_json = summary
        db.flush()
    return validation


def freeze_experiment_evidence(
    db: Session, workflow: models.Workflow, dataset: models.Dataset, *,
    candidate_id: UUID, base_id: UUID, evaluator: Evaluator,
) -> dict:
    snapshot, _ = freeze_exact_cases(
        db, run=None, workflow=workflow, expected_output=None, evaluator=evaluator,
        dataset_id=dataset.id, dataset_revision=dataset.revision, purpose="analysis",
    )
    return {
        "snapshot_id": str(snapshot.id),
        "base_manifest_id": str(_manifest(db, workflow, db.get(models.WorkflowVersion, base_id)).id),
        "candidate_manifest_id": str(_manifest(db, workflow, db.get(models.WorkflowVersion, candidate_id)).id),
    }


def validate_repair(
    db: Session, repair: models.RunRepair, *, expected_output: str | None,
    runner: ArmRunner | None = None, dataset_id: UUID | None = None,
    dataset_revision: int | None = None,
) -> models.RunRepairValidation:
    validation = prepare_validation(
        db, repair, expected_output=expected_output, dataset_id=dataset_id,
        dataset_revision=dataset_revision,
    )
    return execute_validation(db, validation, runner=runner)


def adopt(
    db: Session,
    repair: models.RunRepair,
    *,
    expected_revision: int,
    mode: str,
) -> models.Workflow:
    if mode not in {"validated", "unvalidated"}:
        raise HTTPException(status_code=422, detail="adoption_mode must be validated or unvalidated")
    if repair.candidate_version_id is None:
        raise HTTPException(status_code=409, detail="Repair has no candidate")
    if (
        repair.state == "adopted" and repair.adoption_mode == mode
        and expected_revision == repair.base_draft_revision
    ):
        return db.get(models.Workflow, repair.workflow_id)
    require_current_base(db, repair)
    if expected_revision != repair.base_draft_revision:
        raise HTTPException(409, {"code": "base_changed"})
    workflow = db.query(models.Workflow).filter_by(id=repair.workflow_id).with_for_update().first()
    if workflow is not None:
        db.refresh(workflow)
        candidate = db.get(models.WorkflowVersion, repair.candidate_version_id)
        if candidate is None or candidate.workflow_id != workflow.id:
            raise HTTPException(409, {"code": "candidate_unavailable"})
        try:
            _manifest_values(db, workflow, candidate)
            if workflow.active_knowledge_revision_id:
                assert_revision_allowed(db, revision_id=workflow.active_knowledge_revision_id, workflow_id=workflow.id)
        except KnowledgeAccessDenied:
            raise HTTPException(409, {"code": "source_revoked"}) from None
    if mode == "validated":
        attempts = (
            db.query(models.RunRepairValidation)
            .filter(
                models.RunRepairValidation.repair_id == repair.id,
                models.RunRepairValidation.candidate_version_id == repair.candidate_version_id,
            )
            .order_by(models.RunRepairValidation.created_at.desc(), models.RunRepairValidation.id.desc())
        )
        latest = next((
            row for row in attempts
            if (snapshot := db.get(models.EvaluationSnapshot, row.evaluation_snapshot_id)) is not None
            and (snapshot.plan_json or {}).get("purpose") == "repair_validation"
            and workflow is not None and dependencies_current(db, row, workflow)
        ), None)
        if latest is None or (
            latest.status != "passed" or latest.summary_json.get("comparison_policy") != POLICY
            or latest.summary_json.get("content_unavailable")
            or db.get(models.EvaluationSnapshot, latest.evaluation_snapshot_id).plan_json.get("content_unavailable")
        ):
            raise HTTPException(status_code=409, detail="Validated adoption requires a passing comparison")
    version = db.get(models.WorkflowVersion, repair.candidate_version_id)
    if workflow is None or version is None:
        raise HTTPException(status_code=404, detail="Repair target not found")
    published = workflow.published_version_id
    try:
        adopt_draft(db, workflow, version, expected_revision=expected_revision)
    except DraftConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "DRAFT_CHANGED", "draft_revision": exc.revision},
        ) from exc
    if workflow.published_version_id != published:
        raise RuntimeError("adoption published the workflow")
    repair.state = "adopted"
    repair.adoption_mode = mode
    repair.adopted_at = datetime.now(timezone.utc)
    db.flush()
    return workflow


def public_repair(repair: models.RunRepair) -> dict:
    return {
        "id": str(repair.id),
        "workflow_id": str(repair.workflow_id),
        "source_run_id": str(repair.source_run_id) if repair.source_run_id else None,
        "state": repair.state,
        "base_version_id": str(repair.base_version_id),
        "base_draft_revision": repair.base_draft_revision,
        "candidate_version_id": str(repair.candidate_version_id) if repair.candidate_version_id else None,
        "adoption_mode": repair.adoption_mode,
        "publishable": False,
    }


def open_repair(
    db: Session,
    *,
    user_id: UUID,
    payload: repair_schema.OpenRepairRequest | None = None,
    key: str | None = None,
    source_run_id: UUID | None = None,
) -> RunRepair:
    """Dispatch the local reviewed-base and remote source-only open contracts."""
    if payload is not None:
        return _open_local_repair(db, user_id=user_id, payload=payload, key=key or "")
    if source_run_id is None:
        raise RepairError(422, "source_run_required", "A source run is required.")
    return _open_remote_repair(db, user_id=user_id, source_run_id=source_run_id)


def create_candidate(
    db: Session,
    repair: RunRepair,
    *,
    user_id: UUID | None = None,
    payload: repair_schema.CreateCandidateRequest | None = None,
    key: str | None = None,
    proposal_id: UUID | None = None,
) -> Any:
    """Dispatch reviewed local candidate creation and remote durable creation."""
    if payload is not None:
        return _create_local_candidate(
            db=db, repair=repair, user_id=user_id, payload=payload, key=key,
        )
    return _create_remote_candidate(db, repair, proposal_id=proposal_id)
