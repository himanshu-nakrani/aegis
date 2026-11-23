"""Freeze ordered dataset cases, expectations, context, and evaluators."""
from __future__ import annotations

import copy
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from sqlalchemy import update
from sqlalchemy.orm import Session, joinedload

from app.db import models
from app.db.release_models import EvaluationSnapshot, EvaluationSnapshotItem
from app.schemas.release import EvaluatorConfig, EvaluationSnapshotCreate
from app.services.eval import EVAL_PRESETS, SCORE_WEIGHTS, build_eval_instruction
from app.services.eval_preset_service import get_preset_config
from app.services.execution_manifests import content_hash, release_error

REFERENCE_EVALUATOR_TYPES = frozenset({"exact", "substring", "embedding", "numeric"})
DETERMINISTIC_EVALUATOR_TYPES = frozenset(REFERENCE_EVALUATOR_TYPES | {"regex", "json_schema"})
MAX_CASES = 500
MAX_INPUT_CHARS = 20_000


def expand_evaluator_config(db: Session, user_id: UUID, raw: EvaluatorConfig | dict) -> dict:
    config = raw if isinstance(raw, EvaluatorConfig) else EvaluatorConfig.model_validate(raw)
    result = config.model_dump(mode="json")
    for index, evaluator in enumerate(result["evaluators"]):
        eval_type = evaluator["eval_type"]
        evaluator.setdefault("reference_required", eval_type in REFERENCE_EVALUATOR_TYPES)
        if evaluator["reference_required"] is None:
            evaluator["reference_required"] = eval_type in REFERENCE_EVALUATOR_TYPES
        if not evaluator["required"]:
            raise release_error(422, "INVALID_RELEASE_CONFIG", "Release evidence evaluators must be required; optional scores cannot be omitted")
        preset = evaluator.get("preset_id") or evaluator.get("builtin_preset")
        if preset:
            expanded = get_preset_config(db, user_id, preset)
            if expanded is None:
                raise release_error(422, "INVALID_RELEASE_CONFIG", f"Evaluator '{evaluator['key']}' preset is unavailable")
            evaluator["criteria"] = expanded["criteria"]
            evaluator["instruction"] = expanded["instruction"]
            evaluator["config"] = {**(evaluator.get("config") or {}), "score_weights": expanded["score_weights"]}
        elif eval_type == "llm":
            evaluator["instruction"] = evaluator.get("instruction") or build_eval_instruction(None, evaluator.get("criteria"))
            evaluator["config"] = {**(evaluator.get("config") or {}), "score_weights": (evaluator.get("config") or {}).get("score_weights") or dict(SCORE_WEIGHTS)}
        if eval_type == "llm" and evaluator.get("provider"):
            from app.services.llm_providers import PROVIDERS
            if evaluator["provider"] not in PROVIDERS:
                raise release_error(422, "INVALID_RELEASE_CONFIG", f"Evaluator '{evaluator['key']}' provider is unknown")
        cfg = evaluator.get("config") or {}
        if eval_type == "regex" and not cfg.get("pattern"):
            raise release_error(422, "INVALID_RELEASE_CONFIG", f"Evaluator '{evaluator['key']}' requires config.pattern")
        if eval_type == "embedding":
            threshold = cfg.get("similarity_threshold", 0.75)
            if not isinstance(threshold, (int, float)) or isinstance(threshold, bool) or not 0 <= threshold <= 1:
                raise release_error(422, "INVALID_RELEASE_CONFIG", f"Evaluator '{evaluator['key']}' similarity threshold is invalid")
        if eval_type == "numeric":
            tolerance = cfg.get("tolerance", 0)
            if not isinstance(tolerance, (int, float)) or isinstance(tolerance, bool) or tolerance < 0:
                raise release_error(422, "INVALID_RELEASE_CONFIG", f"Evaluator '{evaluator['key']}' tolerance is invalid")
        if evaluator.get("credential_id"):
            credential = db.query(models.Credential).filter(models.Credential.id == UUID(evaluator["credential_id"]), models.Credential.user_id == user_id).first()
            if credential is None:
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Evaluator '{evaluator['key']}' credential is unavailable")
            evaluator["credential_generation"] = int(getattr(credential, "execution_generation", 1))
        evaluator["evaluator_version"] = "aegis_eval_v1"
    result["evaluator_runtime_version"] = "release_evaluator_v1"
    result["aggregation_weights"] = {key: float(value) for key, value in result["aggregation_weights"].items()}
    return result


def _owned_dataset(db: Session, user_id: UUID, workflow_id: UUID, dataset_id: UUID) -> models.Dataset:
    row = db.query(models.Dataset).filter(models.Dataset.id == dataset_id, models.Dataset.workflow_id == workflow_id, models.Dataset.user_id == user_id).first()
    if row is None:
        raise release_error(404, "DATASET_NOT_FOUND", "Dataset not found")
    return row


def _case_body(*, origin: str, input_text: str, expected_output: str | None, expected_source: str | None, tags: dict, session: list, memory: dict, provenance: dict) -> dict:
    return {
        "origin": origin, "input_text": input_text, "expected_output": expected_output,
        "expected_output_source": expected_source, "tags": tags,
        "session_context": session, "memory_context": memory, "provenance": provenance,
    }


def _validate_case_expectations(evaluators: list[dict], cases: list[dict]) -> None:
    reference_required = any(row.get("reference_required") for row in evaluators)
    if not reference_required:
        return
    missing = [case.get("dataset_item_id") or case.get("source_run_id") or case["ordinal"] for case in cases if case["expected_output"] is None]
    if missing:
        raise release_error(422, "MISSING_EXPECTATION", "Reference-dependent evaluators require an expectation for every case", reasons=[{"code": "MISSING_EXPECTATION", "case": str(value)} for value in missing])


def create_evaluation_snapshot(db: Session, user_id: UUID, workflow_id: UUID, payload: EvaluationSnapshotCreate | dict, *, commit: bool = True) -> EvaluationSnapshot:
    payload = payload if isinstance(payload, EvaluationSnapshotCreate) else EvaluationSnapshotCreate.model_validate(payload)
    dataset = _owned_dataset(db, user_id, workflow_id, payload.dataset_id)
    if payload.expected_dataset_revision != int(getattr(dataset, "revision", 1)):
        raise release_error(409, "DATASET_CHANGED", "Dataset revision changed before snapshot capture", current={"dataset_revision": int(getattr(dataset, "revision", 1))})
    eval_config = expand_evaluator_config(db, user_id, payload.evaluator_config)
    raw_items = db.query(models.DatasetItem).filter(models.DatasetItem.dataset_id == dataset.id).order_by(models.DatasetItem.ordinal, models.DatasetItem.created_at, models.DatasetItem.id).all()
    if len(raw_items) + len(payload.supplemental_cases) > MAX_CASES:
        raise release_error(422, "INVALID_RELEASE_CONFIG", f"Evaluation snapshots are capped at {MAX_CASES} cases")
    cases: list[dict] = []
    for ordinal, item in enumerate(raw_items):
        if len(item.input_text or "") > MAX_INPUT_CHARS:
            raise release_error(422, "INVALID_RELEASE_CONFIG", "A dataset case exceeds the execution input limit")
        body = _case_body(
            origin="dataset", input_text=item.input_text or "", expected_output=item.expected_output,
            expected_source="dataset" if item.expected_output is not None else None, tags=item.tags or {},
            session=[], memory={}, provenance={"dataset_item_id": str(item.id)},
        )
        cases.append({"ordinal": ordinal, "dataset_item_id": str(item.id), "source_run_id": None, **body})
    for supplemental in payload.supplemental_cases:
        source_run = None
        if supplemental.source_run_id:
            source_run = db.query(models.WorkflowRun).join(models.WorkflowVersion, models.WorkflowVersion.id == models.WorkflowRun.workflow_version_id).join(models.Workflow, models.Workflow.id == models.WorkflowVersion.workflow_id).filter(
                models.WorkflowRun.id == supplemental.source_run_id,
                models.Workflow.user_id == user_id,
                models.Workflow.id == workflow_id,
            ).first()
            if source_run is None:
                raise release_error(404, "RUN_NOT_FOUND", "Source run not found")
        input_text = supplemental.input_text if supplemental.input_text is not None else (source_run.input_text if source_run else None)
        if input_text is None:
            raise release_error(422, "MISSING_INPUT", "Supplemental case input is unavailable")
        if len(input_text) > MAX_INPUT_CHARS:
            raise release_error(422, "INVALID_RELEASE_CONFIG", "Supplemental case exceeds the execution input limit")
        if supplemental.expected_output_source == "dataset":
            if source_run is None:
                raise release_error(422, "MISSING_EXPECTATION", "A dataset expectation requires a matching captured source run")
            captured = db.query(models.DatasetItem).filter(models.DatasetItem.dataset_id == dataset.id).filter(models.DatasetItem.expected_output == supplemental.expected_output).all()
            matching = [item for item in captured if (item.tags or {}).get("source_run_id") == str(source_run.id)]
            if not matching or supplemental.expected_output is None:
                raise release_error(422, "MISSING_EXPECTATION", "Matching owned dataset expectation not found")
        if supplemental.expected_output is None and any(row.get("reference_required") for row in eval_config["evaluators"]):
            raise release_error(422, "MISSING_EXPECTATION", "Supplemental case requires an expectation")
        provenance = {
            "source_run_id": str(source_run.id) if source_run else None,
            "input_modified": bool(source_run and supplemental.input_text is not None and supplemental.input_text != source_run.input_text),
            "assisted_draft": supplemental.assisted_draft,
        }
        body = _case_body(
            origin="supplemental", input_text=input_text, expected_output=supplemental.expected_output,
            expected_source=supplemental.expected_output_source if supplemental.expected_output is not None else None,
            tags=supplemental.tags, session=copy.deepcopy(supplemental.session_context), memory=copy.deepcopy(supplemental.memory_context), provenance=provenance,
        )
        cases.append({"ordinal": len(cases), "dataset_item_id": None, "source_run_id": str(source_run.id) if source_run else None, "focal": supplemental.focal, **body})
    _validate_case_expectations(eval_config["evaluators"], cases)
    for case in cases:
        case["content_hash"] = content_hash({key: value for key, value in case.items() if key != "ordinal"})
    snapshot_body = {
        "workflow_id": str(workflow_id), "dataset_id": str(dataset.id), "dataset_revision": int(getattr(dataset, "revision", 1)),
        "evaluator_config": eval_config, "cases": cases,
    }
    evaluator_hash = content_hash(eval_config)
    snapshot_hash = content_hash(snapshot_body)
    existing = db.query(EvaluationSnapshot).filter(
        EvaluationSnapshot.user_id == user_id,
        EvaluationSnapshot.workflow_id == workflow_id,
        EvaluationSnapshot.content_hash == snapshot_hash,
    ).first()
    if existing is not None:
        snapshot = get_evaluation_snapshot(db, user_id, existing.id, workflow_id=workflow_id)
        if commit:
            db.commit()
        return snapshot
    snapshot = EvaluationSnapshot(
        user_id=user_id, workflow_id=workflow_id, dataset_id=dataset.id,
        dataset_revision=int(getattr(dataset, "revision", 1)), evaluator_config_json=eval_config,
        evaluator_hash=evaluator_hash, content_hash=snapshot_hash, item_count=len(cases),
        sealed_at=datetime.now(timezone.utc),
    )
    db.add(snapshot)
    db.flush()
    for case in cases:
        db.add(EvaluationSnapshotItem(
            snapshot_id=snapshot.id, ordinal=case["ordinal"], dataset_item_id=UUID(case["dataset_item_id"]) if case.get("dataset_item_id") else None,
            source_run_id=UUID(case["source_run_id"]) if case.get("source_run_id") else None,
            origin="focal" if case.get("focal") else case["origin"], input_text=case["input_text"],
            expected_output=case["expected_output"], expected_output_source=case["expected_output_source"],
            tags_json=case["tags"], session_context_json=case["session_context"], memory_context_json=case["memory_context"],
            provenance_json=case["provenance"], content_hash=case["content_hash"],
        ))
    # A concurrent dataset mutation must advance the revision through the shared
    # mutation discipline. Re-read after all copied rows are staged, and CAS the
    # observed parent revision before sealing the transaction.
    db.flush()
    observed = db.query(models.Dataset.revision).filter(models.Dataset.id == dataset.id).scalar()
    if int(observed) != payload.expected_dataset_revision:
        db.rollback()
        raise release_error(409, "DATASET_CHANGED", "Dataset changed while snapshot was captured", current={"dataset_revision": int(observed)})
    guarded = db.execute(update(models.Dataset).where(models.Dataset.id == dataset.id, models.Dataset.revision == payload.expected_dataset_revision).values(id=dataset.id)).rowcount
    if guarded != 1:
        db.rollback()
        raise release_error(409, "DATASET_CHANGED", "Dataset changed while snapshot was captured")
    if commit:
        db.commit()
        db.refresh(snapshot)
    snapshot.items.sort(key=lambda item: item.ordinal)  # deterministic before first relationship load
    return snapshot


def create_snapshot(db: Session, *, user_id: UUID, workflow_id: UUID, source_run_id: UUID | None, request: dict, execution_consent: dict | None = None) -> dict[str, str]:
    if not isinstance(execution_consent, dict) or execution_consent.get("execute_cases") is not True:
        raise release_error(422, "EXECUTION_CONSENT_REQUIRED", "Review and approve the exact execution cases before snapshot creation")
    payload = EvaluationSnapshotCreate.model_validate(request)
    if payload.dataset_id == UUID(int=0):
        private = models.Dataset(user_id=user_id, workflow_id=workflow_id, name="Private supplemental evaluation cases", revision=1)
        db.add(private)
        db.flush()
        payload = payload.model_copy(update={"dataset_id": private.id, "expected_dataset_revision": 1})
    if source_run_id is not None:
        focal_cases = [case for case in payload.supplemental_cases if case.focal]
        if len(focal_cases) != 1 or focal_cases[0].source_run_id != source_run_id:
            raise release_error(422, "FOCAL_CASE_REQUIRED", "The repair source run must be the single supplemental focal case")
    snapshot = create_evaluation_snapshot(db, user_id, workflow_id, payload, commit=False)
    focal = next((item for item in snapshot.items if item.origin == "focal"), None)
    if focal is None:
        db.rollback()
        raise release_error(422, "FOCAL_CASE_REQUIRED", "One explicit supplemental focal case is required")
    db.commit()
    return {"id": str(snapshot.id), "focal_case_id": str(focal.id), "content_hash": snapshot.content_hash}


def get_evaluation_snapshot(db: Session, user_id: UUID, snapshot_id: UUID, *, workflow_id: UUID | None = None, include_items: bool = True) -> EvaluationSnapshot:
    query = db.query(EvaluationSnapshot).filter(EvaluationSnapshot.id == snapshot_id, EvaluationSnapshot.user_id == user_id)
    if workflow_id is not None:
        query = query.filter(EvaluationSnapshot.workflow_id == workflow_id)
    if include_items:
        query = query.options(joinedload(EvaluationSnapshot.items))
    snapshot = query.first()
    if snapshot is None:
        raise release_error(404, "SNAPSHOT_NOT_FOUND", "Evaluation snapshot not found")
    if snapshot.content_erased_at is not None:
        raise release_error(410, "EVIDENCE_CONTENT_UNAVAILABLE", "Evaluation snapshot content was erased")
    return snapshot


def snapshot_item_body(item: EvaluationSnapshotItem) -> dict:
    return {
        "id": str(item.id), "ordinal": item.ordinal, "dataset_item_id": str(item.dataset_item_id) if item.dataset_item_id else None,
        "source_run_id": str(item.source_run_id) if item.source_run_id else None, "origin": item.origin,
        "input_text": item.input_text, "expected_output": item.expected_output,
        "expected_output_source": item.expected_output_source, "tags": item.tags_json or {},
        "session_context": item.session_context_json or [], "memory_context": item.memory_context_json or {},
        "provenance": item.provenance_json or {}, "content_hash": item.content_hash,
    }
