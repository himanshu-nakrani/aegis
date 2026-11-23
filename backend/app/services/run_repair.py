"""Human-directed run repair: consent, supported patches, branches and evidence.

This service never publishes, schedules, resumes a production run, or mutates a
shared prompt. The shared publishing engine remains authoritative for manifests,
paired experiments, result reduction and fixture safety. Those integrations are
loaded lazily so the manual review surface can exist before that engine lands;
missing evidence services are explicit blockers, never local substitute runs.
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

from sqlalchemy import func, update
from sqlalchemy.orm import Session, joinedload

from app.config import settings
from app.db import models
from app.db.database import SessionLocal
from app.db.repair_models import (
    RunRepair,
    RunRepairContext,
    RunRepairOperation,
    RunRepairProposal,
    RunRepairValidation,
)
from app.schemas import repair as repair_schema
from app.services import assist as assist_service
from app.services.graph_validation import GraphValidationError, validate_workflow_graph
from app.services.llm_providers.registry import PROVIDERS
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


def open_repair(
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
    ordinal = (db.query(func.max(RunRepairContext.ordinal)).filter(RunRepairContext.repair_id == repair.id).scalar() or 0) + 1
    context = RunRepairContext(
        repair_id=repair.id,
        ordinal=ordinal,
        context_hash=content_hash(bundle),
        redacted_bundle_json=bundle,
        evidence_index_json=evidence_index,
        omissions_json=omissions,
        source_permission_refs_json=[],
        provider=payload.provider,
        model=payload.model,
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
def create_candidate(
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
        base_manifest_id=manifests["base_manifest_id"],
        candidate_manifest_id=manifests["candidate_manifest_id"],
        evaluation_snapshot_id=ids["evaluation_snapshot_id"],
        experiment_id=ids["experiment_id"],
        base_draft_revision=repair.base_draft_revision,
        decision_policy_json=decision_policy,
        decision_policy_hash=content_hash(decision_policy),
        focal_case_id=ids["focal_case_id"],
    )
    db.add(validation)
    db.flush()
    _advance_repair(db, repair, selected_validation_id=validation.id, state="validation_queued")
    return validation, {
        "validation_id": str(validation.id), "experiment_id": validation.experiment_id,
        "evaluation_snapshot_id": validation.evaluation_snapshot_id,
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
        shared = function(db=db, user_id=user_id, experiment_id=validation.experiment_id, repair_validation=validation)
        result = shared if isinstance(shared, dict) else shared.model_dump(mode="json")
        experiment = db.query(models.Experiment).filter(
            models.Experiment.id == UUID(validation.experiment_id), models.Experiment.user_id == user_id,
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
            experiment_uuid = UUID(validation.experiment_id)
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
            or validation.base_manifest_id != manifests.get("base_manifest_id")
            or validation.candidate_manifest_id != manifests.get("candidate_manifest_id")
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
        result = await function(db=db, user_id=user_id, experiment_id=validation.experiment_id)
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
    expired = context.revoked_at is not None or _as_utc(context.content_expires_at) <= utcnow()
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
        "content_expires_at": context.content_expires_at.isoformat(),
        "revoked_at": context.revoked_at.isoformat() if context.revoked_at else None,
    }


def serialize_proposal(proposal: RunRepairProposal, *, include_graph: bool = True) -> dict[str, Any]:
    return {
        "proposal_id": str(proposal.id),
        "ordinal": proposal.ordinal,
        "base_version_id": str(proposal.base_version_id),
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
        "base_manifest_id": validation.base_manifest_id,
        "candidate_manifest_id": validation.candidate_manifest_id,
        "evaluation_snapshot_id": validation.evaluation_snapshot_id,
        "experiment_id": validation.experiment_id,
        "base_draft_revision": validation.base_draft_revision,
        "decision_policy": validation.decision_policy_json,
        "decision_policy_hash": validation.decision_policy_hash,
        "focal_case_id": validation.focal_case_id,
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
