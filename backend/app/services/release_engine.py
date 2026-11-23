"""Release policy, run-backed evidence reduction, eligibility, and publication.

Public helpers never accept a verdict, score, executable graph, dependency pin,
or threshold override from a caller.  Evidence is produced by ``execute_run``
and the existing evaluator helpers, then reduced from durable case rows.
"""
from __future__ import annotations

import asyncio
import copy
import logging
import math
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from uuid import UUID

from sqlalchemy.orm import Session

from app.db import models
from app.db.database import SessionLocal
from app.db.release_models import (
    EvaluationSnapshot, EvaluationSnapshotItem, ExecutionManifest,
    ExperimentCaseResult, ReleaseCheck, ReleasePolicy, WorkflowRelease,
)
from app.schemas.release import EvidenceExperimentCreate, ReleasePolicyPut, ReleaseThresholds
from app.services.eval_runner import evaluate_node_async
from app.services.evaluation_snapshots import (
    create_evaluation_snapshot, expand_evaluator_config, get_evaluation_snapshot,
    snapshot_item_body,
)
from pydantic import ValidationError
from app.services.execution_manifests import (
    assert_manifest_current, content_hash, create_execution_manifest,
    get_execution_manifest, manifest_dependency_summary, read_only_preflight, release_error,
    runtime_fingerprint,
)
from app.services.llm_providers import resolve_provider_model

logger = logging.getLogger("aegis.release")
TERMINAL_CHECK_STATUSES = frozenset({"passed", "failed", "inconclusive", "cancelled"})
TERMINAL_EXPERIMENT_STATUSES = frozenset({"completed", "failed", "cancelled", "passed", "inconclusive"})
MAX_OUTPUT_EVIDENCE_BYTES = 64 * 1024


def _owned_workflow(db: Session, user_id: UUID, workflow_id: UUID) -> models.Workflow:
    row = db.query(models.Workflow).filter(models.Workflow.id == workflow_id, models.Workflow.user_id == user_id).first()
    if row is None:
        raise release_error(404, "WORKFLOW_NOT_FOUND", "Workflow not found")
    return row


def _policy_config(policy: ReleasePolicy) -> dict:
    return {
        "dataset_id": str(policy.dataset_id), "evaluator_config": policy.evaluator_config_json,
        "thresholds": policy.thresholds_json, "execution_safety": policy.execution_safety_json,
        "budget": policy.budget_json, "max_age_seconds": policy.max_age_seconds,
    }


def _validate_policy(db: Session, user_id: UUID, workflow_id: UUID, payload: ReleasePolicyPut) -> dict:
    _owned_workflow(db, user_id, workflow_id)
    dataset = db.query(models.Dataset).filter(models.Dataset.id == payload.dataset_id, models.Dataset.workflow_id == workflow_id, models.Dataset.user_id == user_id).first()
    if dataset is None:
        raise release_error(404, "DATASET_NOT_FOUND", "Dataset not found")
    count = db.query(models.DatasetItem).filter(models.DatasetItem.dataset_id == dataset.id).count()
    if count < payload.thresholds.min_cases:
        raise release_error(422, "INVALID_RELEASE_CONFIG", f"Dataset has {count} cases but min_cases is {payload.thresholds.min_cases}")
    evaluator = expand_evaluator_config(db, user_id, payload.evaluator_config)
    if payload.thresholds.allow_unavailable_baseline and not any(
        row["required"] and row["reference_required"] and row["eval_type"] in {"llm", "exact", "substring", "embedding", "numeric"}
        for row in evaluator["evaluators"]
    ):
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Unavailable-baseline recovery requires a reference-grounded correctness evaluator")
    thresholds = payload.thresholds.model_dump(mode="json")
    safety = payload.execution_safety.model_dump(mode="json")
    budget = payload.budget.model_dump(mode="json")
    return {
        "dataset_id": str(dataset.id), "evaluator_config": evaluator, "thresholds": thresholds,
        "execution_safety": safety, "budget": budget, "max_age_seconds": payload.max_age_seconds,
    }


def get_release_policy(db: Session, user_id: UUID, workflow_id: UUID) -> dict:
    _owned_workflow(db, user_id, workflow_id)
    row = db.query(ReleasePolicy).filter(ReleasePolicy.workflow_id == workflow_id, ReleasePolicy.user_id == user_id).first()
    if row is None:
        return {"configured": False, "revision": 0, "policy": None, "config_hash": None}
    return {
        "configured": True, "revision": row.revision, "policy": {
            "dataset_id": str(row.dataset_id), "evaluator_config": row.evaluator_config_json,
            "thresholds": row.thresholds_json, "execution_safety": row.execution_safety_json,
            "budget": row.budget_json, "max_age_seconds": row.max_age_seconds,
        }, "config_hash": row.config_hash,
    }


def put_release_policy(db: Session, user_id: UUID, workflow_id: UUID, payload: ReleasePolicyPut | dict) -> ReleasePolicy:
    payload = payload if isinstance(payload, ReleasePolicyPut) else ReleasePolicyPut.model_validate(payload)
    config = _validate_policy(db, user_id, workflow_id, payload)
    row = db.query(ReleasePolicy).filter(ReleasePolicy.workflow_id == workflow_id, ReleasePolicy.user_id == user_id).with_for_update().first()
    current_revision = row.revision if row else 0
    if payload.expected_revision != current_revision:
        raise release_error(409, "POLICY_CHANGED", "Release policy revision changed", current={"revision": current_revision, "config_hash": row.config_hash if row else None})
    config_hash = content_hash(config)
    if row is None:
        row = ReleasePolicy(workflow_id=workflow_id, user_id=user_id, revision=1, dataset_id=payload.dataset_id,
            evaluator_config_json=config["evaluator_config"], thresholds_json=config["thresholds"],
            execution_safety_json=config["execution_safety"], budget_json=config["budget"],
            max_age_seconds=config["max_age_seconds"], config_hash=config_hash, created_by=user_id)
        db.add(row)
    else:
        # Preserve revision/history on check copies; this one mutable policy row
        # is the sole current configuration and is CAS-protected by the caller.
        row.revision += 1
        row.dataset_id = payload.dataset_id
        row.evaluator_config_json = config["evaluator_config"]
        row.thresholds_json = config["thresholds"]
        row.execution_safety_json = config["execution_safety"]
        row.budget_json = config["budget"]
        row.max_age_seconds = config["max_age_seconds"]
        row.config_hash = config_hash
        row.created_by = user_id
    db.commit()
    db.refresh(row)
    return row


def _release_policy_row(db: Session, user_id: UUID, workflow_id: UUID) -> ReleasePolicy:
    row = db.query(ReleasePolicy).filter(ReleasePolicy.workflow_id == workflow_id, ReleasePolicy.user_id == user_id).first()
    if row is None:
        raise release_error(409, "RELEASE_POLICY_REQUIRED", "Configure a release policy before creating a release check")
    return row


def create_release_check(db: Session, user_id: UUID, workflow_id: UUID, *, version_id: UUID,
                         expected_publication_generation: int, expected_policy_revision: int,
                         idempotency_key: str) -> ReleaseCheck:
    """Capture every release input before durable paid work is dispatched."""
    if not idempotency_key or len(idempotency_key) > 128:
        raise release_error(422, "INVALID_RELEASE_CONFIG", "A bounded Idempotency-Key is required")
    workflow = _owned_workflow(db, user_id, workflow_id)
    policy = _release_policy_row(db, user_id, workflow_id)
    request = {
        "version_id": str(version_id), "expected_publication_generation": expected_publication_generation,
        "expected_policy_revision": expected_policy_revision,
    }
    request_hash = content_hash(request)
    existing = db.query(ReleaseCheck).filter(ReleaseCheck.user_id == user_id, ReleaseCheck.workflow_id == workflow_id, ReleaseCheck.idempotency_key == idempotency_key).first()
    if existing:
        if existing.request_hash != request_hash:
            raise release_error(409, "IDEMPOTENCY_CONFLICT", "Idempotency key was used for a different release check")
        return existing
    generation = int(getattr(workflow, "publication_generation", 0))
    if expected_publication_generation != generation:
        raise release_error(409, "PUBLICATION_CHANGED", "Publication generation changed", current={"publication_generation": generation})
    if expected_policy_revision != policy.revision:
        raise release_error(409, "POLICY_CHANGED", "Release policy changed", current={"revision": policy.revision, "config_hash": policy.config_hash})
    thresholds = ReleaseThresholds.model_validate(policy.thresholds_json)
    baseline_version = None
    baseline_manifest = None
    baseline_execution = "first_publish"
    if workflow.published_version_id:
        baseline_version = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == workflow.published_version_id, models.WorkflowVersion.workflow_id == workflow_id).first()
        if baseline_version is None:
            raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Published baseline version is unavailable")
        baseline_execution = "required"
    candidate_manifest = create_execution_manifest(db, user_id, workflow_id, version_id, commit=False)
    if baseline_version is not None:
        existing_release = None
        published_release_id = getattr(workflow, "published_release_id", None)
        if published_release_id:
            existing_release = db.query(WorkflowRelease).filter(WorkflowRelease.id == published_release_id, WorkflowRelease.user_id == user_id).first()
        if existing_release:
            baseline_manifest = get_execution_manifest(db, user_id, existing_release.execution_manifest_id, workflow_id=workflow_id)
        else:
            baseline_manifest = create_execution_manifest(db, user_id, workflow_id, baseline_version.id, commit=False)
    snapshot = create_evaluation_snapshot(db, user_id, workflow_id, {
        "dataset_id": str(policy.dataset_id), "expected_dataset_revision": int(getattr(db.query(models.Dataset).get(policy.dataset_id), "revision", 1)),
        "evaluator_config": policy.evaluator_config_json, "supplemental_cases": [],
    }, commit=False)
    if snapshot.item_count < thresholds.min_cases:
        db.rollback()
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Frozen snapshot has fewer cases than the policy minimum")
    unsafe = read_only_preflight(candidate_manifest)
    if baseline_manifest and baseline_execution == "required":
        unsafe.extend(read_only_preflight(baseline_manifest))
    if unsafe:
        db.rollback()
        raise release_error(409, "UNSAFE_EVALUATION", "Workflow contains effects that cannot run in read-only evaluation", reasons=unsafe)
    experiment = models.Experiment(
        user_id=user_id, workflow_id=workflow_id, dataset_id=policy.dataset_id,
        kind="regression" if baseline_version else "batch", version_id=version_id,
        baseline_version_id=baseline_version.id if baseline_version else None, status="pending",
        purpose="release_check", summary_json={},
        options_json={"validation_policy": policy.thresholds_json, "policy_hash": policy.config_hash, "budget": policy.budget_json},
        execution_safety_json=policy.execution_safety_json,
        evaluation_snapshot_id=snapshot.id, candidate_manifest_id=candidate_manifest.id,
        baseline_manifest_id=baseline_manifest.id if baseline_manifest else None,
    )
    db.add(experiment)
    db.flush()
    check = ReleaseCheck(
        user_id=user_id, workflow_id=workflow_id, candidate_version_id=version_id,
        baseline_version_id=baseline_version.id if baseline_version else None,
        candidate_manifest_id=candidate_manifest.id,
        baseline_manifest_id=baseline_manifest.id if baseline_manifest else None,
        evaluation_snapshot_id=snapshot.id, experiment_id=experiment.id,
        captured_publication_generation=generation,
        captured_release_id=getattr(workflow, "published_release_id", None),
        policy_revision=policy.revision, policy_hash=policy.config_hash, policy_snapshot_json=_policy_config(policy),
        baseline_execution=baseline_execution, status="queued", request_hash=request_hash,
        idempotency_key=idempotency_key,
    )
    db.add(check)
    db.flush()
    for item in snapshot.items:
        db.add(ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=item.id, arm="candidate", outcome="pending"))
        if baseline_version:
            db.add(ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=item.id, arm="baseline", outcome="pending"))
    from app.services.job_queue import create_job
    job = create_job(db, job_type="release_check", user_id=user_id, workflow_id=workflow_id,
        payload={"check_id": str(check.id)}, idempotency_key=idempotency_key, commit=False)
    check.job_id = job.id
    db.commit()
    db.refresh(check)
    return check


async def run_release_check(check_id: UUID) -> None:
    db = SessionLocal(expire_on_commit=False)
    try:
        check = db.query(ReleaseCheck).filter(ReleaseCheck.id == check_id).first()
        if check:
            await run_evidence_experiment(check.experiment_id)
    finally:
        db.close()


async def execute_release_check(job_id: UUID, *, lease_token: UUID | None = None) -> dict[str, Any]:
    with SessionLocal() as db:
        check = db.query(ReleaseCheck).filter(ReleaseCheck.job_id == job_id).first()
        job = db.get(models.BackgroundJob, job_id)
        if job is not None and job.payload_json.get("purpose") == "repair_validation":
            experiment_id = UUID(job.payload_json["experiment_id"])
        elif check is not None:
            check.status = "running"
            db.commit()
            experiment_id = check.experiment_id
        else:
            raise ValueError("Release job has no evidence experiment")
    await run_evidence_experiment(experiment_id)
    with SessionLocal() as db:
        job = db.get(models.BackgroundJob, job_id)
        if job is None or (lease_token is not None and job.lease_token != lease_token):
            raise RuntimeError("Release-check lease lost")
        check = db.query(ReleaseCheck).filter(ReleaseCheck.job_id == job_id).first()
        return {"check_id": str(check.id) if check else None, "experiment_id": str(experiment_id)}


async def _create_evidence_experiment(db: Session, user_id: UUID, workflow_id: UUID, *, purpose: str,
                                      snapshot: EvaluationSnapshot, candidate: ExecutionManifest,
                                      baseline: ExecutionManifest | None, validation_policy: dict,
                                      execution_safety: dict, budget: dict) -> models.Experiment:
    if purpose not in {"repair_validation", "analysis"}:
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Only repair/analysis services can use the shared evidence creation API")
    _owned_workflow(db, user_id, workflow_id)
    if snapshot.workflow_id != workflow_id or candidate.workflow_id != workflow_id or candidate.user_id != user_id:
        raise release_error(404, "ARTIFACT_NOT_FOUND", "Evidence artifact not found")
    if baseline and (baseline.workflow_id != workflow_id or baseline.user_id != user_id):
        raise release_error(404, "ARTIFACT_NOT_FOUND", "Evidence artifact not found")
    ReleaseThresholds.model_validate(validation_policy)
    if candidate.workflow_version_id == (baseline.workflow_version_id if baseline else None):
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Candidate and baseline must be distinct stored versions")
    if read_only_preflight(candidate) or (baseline and read_only_preflight(baseline)):
        raise release_error(409, "UNSAFE_EVALUATION", "Evidence workflow is not read-only")
    experiment = models.Experiment(
        user_id=user_id, workflow_id=workflow_id, dataset_id=snapshot.dataset_id,
        kind="regression" if baseline else "batch", version_id=candidate.workflow_version_id,
        baseline_version_id=baseline.workflow_version_id if baseline else None, status="pending", purpose=purpose,
        options_json={"validation_policy": validation_policy, "budget": budget},
        execution_safety_json=execution_safety, evaluation_snapshot_id=snapshot.id,
        candidate_manifest_id=candidate.id, baseline_manifest_id=baseline.id if baseline else None,
        summary_json={},
    )
    db.add(experiment)
    db.flush()
    for item in snapshot.items:
        db.add(ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=item.id, arm="candidate", outcome="pending"))
        if baseline:
            db.add(ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=item.id, arm="baseline", outcome="pending"))
    db.commit()
    db.refresh(experiment)
    return experiment


async def create_evidence_experiment(db: Session, user_id: UUID, payload: EvidenceExperimentCreate | dict, *, purpose: str = "repair_validation") -> models.Experiment:
    """Shared repair/analysis experiment factory. It cannot create release checks."""
    payload = payload if isinstance(payload, EvidenceExperimentCreate) else EvidenceExperimentCreate.model_validate(payload)
    snapshot = get_evaluation_snapshot(db, user_id, payload.evaluation_snapshot_id, workflow_id=payload.workflow_id)
    candidate = get_execution_manifest(db, user_id, payload.candidate_manifest_id, workflow_id=payload.workflow_id)
    baseline = get_execution_manifest(db, user_id, payload.baseline_manifest_id, workflow_id=payload.workflow_id) if payload.baseline_manifest_id else None
    return await _create_evidence_experiment(
        db, user_id, payload.workflow_id, purpose=purpose, snapshot=snapshot, candidate=candidate,
        baseline=baseline, validation_policy=payload.validation_policy.model_dump(mode="json"),
        execution_safety=payload.execution_safety.model_dump(mode="json"), budget=payload.budget.model_dump(mode="json"),
    )


def _evaluation_meta(definition: dict, item: EvaluationSnapshotItem, *, db: Session, user_id: UUID) -> dict:
    config = definition.get("config") or {}
    meta: dict[str, Any] = {
        "eval_type": definition["eval_type"], "eval_expected": item.expected_output,
        "eval_baseline": item.expected_output, "eval_pattern": config.get("pattern"),
        "eval_similarity_threshold": config.get("similarity_threshold"),
        "eval_tolerance": config.get("tolerance"), "criteria": definition.get("criteria"),
        "eval_instruction": definition.get("instruction"), "score_weights": config.get("score_weights"),
        "eval_preset": definition.get("builtin_preset"),
    }
    if definition["eval_type"] == "llm":
        data = {
            "provider": definition.get("provider"), "model": definition.get("model"),
            "credentialId": str(definition["credential_id"]) if definition.get("credential_id") else None,
        }
        meta["_provider_model"] = resolve_provider_model(data, {"_user_id": str(user_id)})
    return meta


async def _evaluate_output(output: str, item: EvaluationSnapshotItem, evaluators: list[dict], *, db: Session, user_id: UUID) -> dict:
    results: list[dict] = []
    incomplete: list[str] = []
    judge_usage: dict[str, int | float | None] = {"total_tokens": 0, "cost_usd": 0.0, "pricing_status": "priced"}
    for definition in evaluators:
        try:
            value = await evaluate_node_async(output, _evaluation_meta(definition, item, db=db, user_id=user_id), request_context=item.expected_output)
            score = value.get("aggregate_score")
            if not isinstance(score, (int, float)) or isinstance(score, bool) or not math.isfinite(float(score)) or not 1 <= float(score) <= 5:
                incomplete.append(f"invalid_score:{definition['key']}")
                score = None
            deterministic_failed = definition["eval_type"] != "llm" and value.get("passed") is not True
            results.append({"key": definition["key"], "eval_type": definition["eval_type"], "required": definition["required"],
                "score": score, "passed": value.get("passed"), "applicability": "completed_outputs",
                "reasoning": value.get("reasoning"), "deterministic_failed": deterministic_failed})
            usage = value.get("_token_usage") or {}
            judge_usage["total_tokens"] = int(judge_usage["total_tokens"] or 0) + int(usage.get("total_tokens") or 0)
            cost = usage.get("cost_usd")
            if cost is None and definition["eval_type"] == "llm":
                judge_usage["pricing_status"] = "unpriced"
                judge_usage["cost_usd"] = None
            elif judge_usage["cost_usd"] is not None:
                judge_usage["cost_usd"] = float(judge_usage["cost_usd"]) + float(cost or 0)
        except Exception as exc:  # noqa: BLE001 — evaluator failure means incomplete evidence
            logger.warning("Release evaluator failed", extra={"evaluator": definition["key"], "error_type": type(exc).__name__})
            results.append({"key": definition["key"], "eval_type": definition["eval_type"], "required": definition["required"], "score": None, "passed": None, "error_code": "EVALUATOR_FAILED"})
            incomplete.append(f"evaluator_failed:{definition['key']}")
    weighted = 0.0
    weights = 0.0
    for definition, result in zip(evaluators, results):
        weight = definition["_weight"]
        weights += weight
        if result.get("score") is None:
            continue
        weighted += float(result["score"]) * weight
    aggregate = weighted / weights if weights and not incomplete else None
    if any(row.get("deterministic_failed") for row in results):
        # Keep the measured numeric score for diagnostics; the reducer separately
        # requires every deterministic assertion to pass.
        if aggregate is None and not incomplete:
            aggregate = weighted / weights if weights else None
    return {"results": results, "aggregate_score": aggregate, "incomplete_reasons": incomplete,
            "deterministic_failed": any(row.get("deterministic_failed") for row in results), "judge_usage": judge_usage}


def _poll_terminal_run(run_id: UUID) -> models.WorkflowRun | None:
    from app.services.invoke_runner import poll_run_terminal_result
    result = poll_run_terminal_result(run_id)
    if result is None:
        return None
    with SessionLocal(expire_on_commit=False) as session:
        row = session.query(models.WorkflowRun).filter(models.WorkflowRun.id == run_id).first()
        return copy.copy(row) if row is not None else None

async def _execute_arm(db: Session, experiment: models.Experiment, case: ExperimentCaseResult,
                       item: EvaluationSnapshotItem, manifest: ExecutionManifest,
                       evaluators: list[dict], deadline: float) -> ExperimentCaseResult:
    from app.config import settings
    from app.services.executor import execute_run
    if case.outcome not in {"pending"}:
        return case
    now = datetime.now(timezone.utc)
    session_id = f"release-{experiment.id}-{item.id}-{case.arm}"
    run = models.WorkflowRun(
        workflow_version_id=manifest.workflow_version_id, status="pending", input_text=item.input_text,
        session_id=session_id, tags_json={"evidence_experiment_id": str(experiment.id), "case_id": str(item.id), "arm": case.arm},
        metrics_json={
            "evaluation_snapshot_id": str(experiment.evaluation_snapshot_id),
            "evaluation_session_context": item.session_context_json or [],
            "evaluation_memory_context": item.memory_context_json or {},
            "execution_safety": experiment.execution_safety_json or {"mode": "read_only"},
            "evidence_mode": True,
        },
        execution_manifest_id=manifest.id,
    )
    db.add(run)
    db.flush()
    case.run_id = run.id
    case.started_at = now
    db.commit()
    run_id = run.id
    try:
        if settings.run_execution_mode != "worker":
            # Evidence jobs await the actual workflow task. Merely scheduling a
            # run would read its pending row and could never produce a verdict.
            await asyncio.wait_for(execute_run(run_id), timeout=max(0.001, deadline - time.monotonic()))
        else:
            # Worker-mode run ownership stays with the durable run worker. The
            # job itself is fenced; poll the real row rather than inventing a
            # second executor in the API process.
            while time.monotonic() < deadline:
                terminal = await asyncio.to_thread(_poll_terminal_run, run_id)
                if terminal is not None:
                    break
                if _cancel_requested(db, experiment.id):
                    case.outcome, case.incomplete_reason = "cancelled", "cancelled"
                    break
                await asyncio.sleep(0.1)
            else:
                case.outcome, case.incomplete_reason = "incomplete", "deadline_exceeded"
    except (asyncio.TimeoutError, asyncio.CancelledError):
        case.outcome = "cancelled" if _cancel_requested(db, experiment.id) else "incomplete"
        case.incomplete_reason = "deadline_exceeded" if not _cancel_requested(db, experiment.id) else "cancelled"
        case.error_code = case.incomplete_reason
    except Exception as exc:  # noqa: BLE001 — persisted run status differentiates genuine workflow failure
        logger.warning("Evidence arm crashed", extra={"run_id": str(run_id), "error_type": type(exc).__name__})
    finally:
        db.expire_all()
    done = db.query(models.WorkflowRun).filter(models.WorkflowRun.id == run_id).first()
    if case.outcome == "pending":
        if done is None:
            case.outcome, case.incomplete_reason = "incomplete", "run_missing"
        elif done.status == "completed":
            case.execution_success = True
            output = done.final_output
            if output is None:
                case.outcome, case.incomplete_reason = "incomplete", "missing_output"
            elif len(output.encode("utf-8")) > MAX_OUTPUT_EVIDENCE_BYTES:
                case.outcome, case.incomplete_reason = "incomplete", "output_evidence_overflow"
            else:
                case.output_text = output
                case.outcome = "completed"
        elif done.status in {"failed"}:
            case.outcome, case.execution_success, case.incomplete_reason = "failed", False, "workflow_failed"
        elif done.status == "cancelled":
            case.outcome, case.incomplete_reason = "cancelled", "cancelled"
        else:
            case.outcome, case.incomplete_reason = "incomplete", "run_not_terminal"
    metrics = (done.metrics_json or {}) if done else {}
    case.latency_ms = metrics.get("latency_ms")
    case.total_tokens = metrics.get("total_tokens")
    case.cost_usd = metrics.get("total_cost_usd")
    case.pricing_status = metrics.get("pricing_status")
    if case.outcome == "completed" and case.output_text is not None:
        evaluated = await _evaluate_output(case.output_text, item, evaluators, db=db, user_id=experiment.user_id)
        case.evaluator_results_json = evaluated["results"]
        case.aggregate_score = evaluated["aggregate_score"]
        case.evaluation_status = "incomplete" if evaluated["incomplete_reasons"] else "scored"
        if evaluated["incomplete_reasons"]:
            case.outcome = "incomplete"
            case.incomplete_reason = evaluated["incomplete_reasons"][0]
        elif evaluated["deterministic_failed"]:
            case.evaluation_status = "scored_assertion_failed"
        usage = evaluated["judge_usage"]
        case.total_tokens = int(case.total_tokens or 0) + int(usage["total_tokens"] or 0)
        if usage["cost_usd"] is not None and case.cost_usd is not None:
            case.cost_usd = float(case.cost_usd) + float(usage["cost_usd"])
        elif usage["pricing_status"] == "unpriced":
            case.pricing_status = "unpriced"
    elif case.outcome == "failed" and case.arm == "baseline":
        case.evaluation_status = "not_applicable"
        case.incomplete_reason = "baseline_workflow_failed"
    elif case.outcome != "completed":
        case.evaluation_status = "incomplete"
    case.completed_at = datetime.now(timezone.utc)
    db.commit()
    return case


def _cancel_requested(db: Session, experiment_id: UUID) -> bool:
    exp = db.query(models.Experiment).filter(models.Experiment.id == experiment_id).first()
    if exp and exp.status == "cancelled":
        return True
    check = db.query(ReleaseCheck).filter(ReleaseCheck.experiment_id == experiment_id).first()
    return bool(check and (check.cancel_requested_at or check.status == "cancelled"))


def _budget_for_experiment(experiment: models.Experiment) -> dict:
    configured = (experiment.options_json or {}).get("budget")
    if configured:
        return configured
    db = SessionLocal()
    try:
        check = db.query(ReleaseCheck).filter(ReleaseCheck.experiment_id == experiment.id).first()
        return ((check.policy_snapshot_json or {}).get("budget") or {}) if check else {}
    finally:
        db.close()


def _budget_stop_reason(db: Session, experiment_id: UUID) -> str | None:
    if _cancel_requested(db, experiment_id):
        return "cancelled"
    experiment = db.query(models.Experiment).filter(models.Experiment.id == experiment_id).first()
    if experiment is None:
        return "cancelled"
    budget = _budget_for_experiment(experiment)
    usage = db.query(ExperimentCaseResult).filter(ExperimentCaseResult.experiment_id == experiment_id).all()
    tokens = sum(int(row.total_tokens or 0) for row in usage)
    if budget.get("max_total_tokens") is not None and tokens >= int(budget["max_total_tokens"]):
        return "budget_exhausted"
    if budget.get("max_total_cost_usd") is not None:
        rows_with_unknown_cost = any(row.total_tokens and row.pricing_status == "unpriced" for row in usage)
        if rows_with_unknown_cost:
            return "budget_cost_unknown"
        spent = sum(float(row.cost_usd or 0) for row in usage)
        if spent >= float(budget["max_total_cost_usd"]):
            return "budget_exhausted"
    return None


async def run_evidence_experiment(experiment_id: UUID) -> None:
    """Execute real paired workflow runs and freeze each arm's measured evidence."""
    db = SessionLocal(expire_on_commit=False)
    try:
        exp = db.query(models.Experiment).filter(models.Experiment.id == experiment_id).first()
        if not exp or exp.purpose not in {"release_check", "repair_validation"}:
            return
        if exp.status in TERMINAL_EXPERIMENT_STATUSES:
            return
        exp.status = "running"
        db.commit()
        snapshot = get_evaluation_snapshot(db, exp.user_id, exp.evaluation_snapshot_id, workflow_id=exp.workflow_id)
        candidate_manifest = get_execution_manifest(db, exp.user_id, exp.candidate_manifest_id, workflow_id=exp.workflow_id)
        baseline_manifest = get_execution_manifest(db, exp.user_id, exp.baseline_manifest_id, workflow_id=exp.workflow_id) if exp.baseline_manifest_id else None
        evaluators = copy.deepcopy(snapshot.evaluator_config_json["evaluators"])
        weights = snapshot.evaluator_config_json["aggregation_weights"]
        for definition in evaluators:
            definition["_weight"] = float(weights[definition["key"]])
        budget = _budget_for_experiment(exp)
        timeout_seconds = int(budget.get("timeout_seconds") or 900)
        deadline = time.monotonic() + timeout_seconds
        policy = ReleaseThresholds.model_validate((exp.options_json or {}).get("validation_policy") or {})
        if snapshot.item_count < policy.min_cases:
            await _finalize_inconclusive(db, exp, [{"code": "INSUFFICIENT_CASES", "expected": policy.min_cases, "actual": snapshot.item_count}])
            return
        for item in snapshot.items:
            stop_reason = _budget_stop_reason(db, exp.id)
            if stop_reason or time.monotonic() >= deadline:
                await cancel_evidence_experiment(db, exp.id, reason="deadline_exceeded" if time.monotonic() >= deadline else (stop_reason or "cancelled"))
                return
            rows = {
                row.arm: row for row in db.query(ExperimentCaseResult).filter(
                    ExperimentCaseResult.experiment_id == exp.id, ExperimentCaseResult.snapshot_item_id == item.id
                ).all()
            }
            arms = ["candidate", "baseline"] if baseline_manifest else ["candidate"]
            # Deterministic case-specific alternation, not global baseline-first bias.
            if uuid.uuid5(uuid.NAMESPACE_URL, str(item.id)).int % 2:
                arms.reverse()
            for order, arm in enumerate(arms, start=1):
                stop_reason = _budget_stop_reason(db, exp.id)
                if stop_reason:
                    await cancel_evidence_experiment(db, exp.id, reason=stop_reason)
                    return
                case = rows.get(arm)
                if case is None:
                    continue
                case.dispatch_order = order
                manifest = candidate_manifest if arm == "candidate" else baseline_manifest
                await _execute_arm(db, exp, case, item, manifest, evaluators, deadline)
        reduction = reduce_evidence(db, exp)
        historical = reduction["verdict"]
        exp.summary_json = reduction
        exp.status = "completed" if historical in {"passed", "failed"} else historical
        exp.completed_at = datetime.now(timezone.utc)
        check = db.query(ReleaseCheck).filter(ReleaseCheck.experiment_id == exp.id).first()
        if check:
            if check.cancel_requested_at:
                historical = "cancelled"
                reduction["verdict"] = historical
                exp.summary_json = reduction
                exp.status = "cancelled"
            check.status = historical
            check.summary_json = reduction
            check.completed_at = datetime.now(timezone.utc)
            if historical == "passed":
                max_age = int((check.policy_snapshot_json or {}).get("max_age_seconds") or 86400)
                check.expires_at = check.completed_at + timedelta(seconds=max_age)
        db.commit()
    except Exception as exc:  # noqa: BLE001 — infrastructure failure is inconclusive
        logger.exception("Evidence experiment failed", extra={"experiment_id": str(experiment_id)})
        db.rollback()
        exp = db.query(models.Experiment).filter(models.Experiment.id == experiment_id).first()
        if exp:
            await _finalize_inconclusive(db, exp, [{"code": "EVIDENCE_INFRASTRUCTURE_FAILED", "error_type": type(exc).__name__}])
            raise
    finally:
        db.close()


async def _finalize_inconclusive(db: Session, exp: models.Experiment, reasons: list[dict]) -> None:
    now = datetime.now(timezone.utc)
    exp.status = "inconclusive"
    exp.completed_at = now
    exp.summary_json = {"verdict": "inconclusive", "violations": reasons}
    check = db.query(ReleaseCheck).filter(ReleaseCheck.experiment_id == exp.id).first()
    if check:
        check.status = "inconclusive"
        check.completed_at = now
        check.summary_json = exp.summary_json
    db.commit()


def _percentile95(values: list[float]) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[math.ceil(0.95 * len(ordered)) - 1]


def _increase_percent(candidate: float, baseline: float) -> float | None:
    if baseline == 0:
        return 0.0 if candidate == 0 else None
    return (candidate - baseline) / baseline * 100.0


def reduce_evidence(db: Session, experiment: models.Experiment) -> dict:
    """Pure deterministic reduction of persisted per-case outcomes."""
    snapshot = get_evaluation_snapshot(db, experiment.user_id, experiment.evaluation_snapshot_id, workflow_id=experiment.workflow_id)
    policy = ReleaseThresholds.model_validate((experiment.options_json or {}).get("validation_policy") or {})
    rows = db.query(ExperimentCaseResult).filter(ExperimentCaseResult.experiment_id == experiment.id).all()
    grouped: dict[UUID, dict[str, ExperimentCaseResult]] = {}
    for row in rows:
        if row.accepted_attempt:
            grouped.setdefault(row.snapshot_item_id, {})[row.arm] = row
    items: list[dict] = []
    comparable = recovered = newly_failed = incomplete = candidate_failures = 0
    comparable_deltas: list[float] = []
    candidate_scores: list[float] = []
    candidate_latencies: list[float] = []
    paired_candidate_latencies: list[float] = []
    paired_baseline_latencies: list[float] = []
    candidate_costs: list[float] = []
    baseline_costs: list[float] = []
    violations: list[dict] = []
    cost_unknown = False
    for item in snapshot.items:
        arms = grouped.get(item.id, {})
        candidate = arms.get("candidate")
        baseline = arms.get("baseline")
        candidate_complete = bool(candidate and candidate.outcome == "completed" and candidate.evaluation_status in {"scored", "scored_assertion_failed"} and candidate.aggregate_score is not None)
        baseline_complete = bool(baseline and baseline.outcome == "completed" and baseline.evaluation_status in {"scored", "scored_assertion_failed"} and baseline.aggregate_score is not None)
        focal_id = ((experiment.options_json or {}).get("repair_focal_policy") or {}).get("focal_case_id")
        is_regression = experiment.purpose != "repair_validation" or str(item.id) != focal_id
        baseline_genuine_failure = bool(baseline and baseline.outcome == "failed" and baseline.execution_success is False)
        if candidate and candidate.execution_success is False:
            candidate_failures += 1
        if not candidate_complete:
            incomplete += 1
            violations.append({"code": "INCOMPLETE_CANDIDATE_EVIDENCE", "case_id": str(item.id), "reason": candidate.incomplete_reason if candidate else "missing_arm"})
        if candidate_complete:
            score = float(candidate.aggregate_score)
            candidate_scores.append(score)
            if candidate.latency_ms is not None:
                candidate_latencies.append(float(candidate.latency_ms))
            if candidate.cost_usd is not None:
                candidate_costs.append(float(candidate.cost_usd))
            else:
                cost_unknown = True
            if score < policy.min_candidate_case_score:
                violations.append({"code": "MIN_CANDIDATE_CASE_SCORE", "case_id": str(item.id), "actual": score, "minimum": policy.min_candidate_case_score})
            if any(row.get("required") and row.get("passed") is False for row in candidate.evaluator_results_json or []):
                violations.append({"code": "DETERMINISTIC_ASSERTION_FAILED", "case_id": str(item.id)})
        if baseline and baseline_complete and not candidate_complete:
            if candidate and candidate.execution_success is False:
                newly_failed += 1
                if is_regression:
                    violations.append({"code": "NEW_CANDIDATE_FAILURE", "case_id": str(item.id)})
            else:
                incomplete += 1
        if candidate_complete and baseline_complete:
            if is_regression:
                comparable += 1
            delta = float(candidate.aggregate_score) - float(baseline.aggregate_score)
            if is_regression:
                comparable_deltas.append(delta)
            if is_regression and delta < -policy.max_case_eval_drop:
                violations.append({"code": "MAX_CASE_EVAL_DROP", "case_id": str(item.id), "actual": delta, "limit": -policy.max_case_eval_drop})
            if candidate.latency_ms is not None and baseline.latency_ms is not None:
                paired_candidate_latencies.append(float(candidate.latency_ms))
                paired_baseline_latencies.append(float(baseline.latency_ms))
            if baseline.cost_usd is not None:
                baseline_costs.append(float(baseline.cost_usd))
            else:
                cost_unknown = True
        elif candidate_complete and baseline_genuine_failure and is_regression:
            recovered += 1
        if experiment.baseline_manifest_id and not baseline_complete and not baseline_genuine_failure:
            incomplete += 1
            violations.append({"code": "INCOMPLETE_BASELINE_EVIDENCE", "case_id": str(item.id), "reason": baseline.incomplete_reason if baseline else "missing_arm"})
        items.append({
            "snapshot_item_id": str(item.id), "ordinal": item.ordinal, "origin": item.origin,
            "comparable": candidate_complete and baseline_complete,
            "recovered": candidate_complete and baseline_genuine_failure,
            "candidate": _case_report(candidate), "baseline": _case_report(baseline),
            "quality_delta": delta if candidate_complete and baseline_complete else None,
        })
    if snapshot.item_count < policy.min_cases:
        violations.append({"code": "MIN_CASES", "actual": snapshot.item_count, "minimum": policy.min_cases})
    avg_candidate = sum(candidate_scores) / len(candidate_scores) if candidate_scores else None
    if avg_candidate is None:
        violations.append({"code": "CANDIDATE_QUALITY_UNAVAILABLE"})
    elif avg_candidate < policy.min_candidate_avg_score:
        violations.append({"code": "MIN_CANDIDATE_AVG_SCORE", "actual": avg_candidate, "minimum": policy.min_candidate_avg_score})
    if experiment.baseline_manifest_id and comparable < policy.min_comparable_cases:
        violations.append({"code": "MIN_COMPARABLE_CASES", "actual": comparable, "minimum": policy.min_comparable_cases})
    mean_delta = sum(comparable_deltas) / len(comparable_deltas) if comparable_deltas else None
    if mean_delta is not None and mean_delta < -policy.max_eval_drop:
        violations.append({"code": "MAX_EVAL_DROP", "actual": mean_delta, "limit": -policy.max_eval_drop})
    if newly_failed > policy.max_new_failure_cases:
        violations.append({"code": "MAX_NEW_FAILURE_CASES", "actual": newly_failed, "limit": policy.max_new_failure_cases})
    candidate_p95 = _percentile95(candidate_latencies)
    baseline_p95 = _percentile95(paired_baseline_latencies)
    paired_candidate_p95 = _percentile95(paired_candidate_latencies)
    if policy.max_candidate_p95_latency_ms is not None:
        sample_count = comparable if experiment.baseline_manifest_id and not policy.recovery_mode else len(candidate_latencies)
        if sample_count < 20:
            violations.append({"code": "INSUFFICIENT_LATENCY_SAMPLES", "actual": sample_count, "minimum": 20})
        elif candidate_p95 is None or candidate_p95 > policy.max_candidate_p95_latency_ms:
            violations.append({"code": "MAX_CANDIDATE_P95_LATENCY", "actual": candidate_p95, "limit": policy.max_candidate_p95_latency_ms})
    latency_increase = _increase_percent(paired_candidate_p95, baseline_p95) if paired_candidate_p95 is not None and baseline_p95 is not None else None
    if policy.max_p95_latency_increase_percent is not None:
        if len(paired_candidate_latencies) < 20:
            violations.append({"code": "INSUFFICIENT_LATENCY_SAMPLES", "actual": len(paired_candidate_latencies), "minimum": 20})
        elif latency_increase is None or latency_increase > policy.max_p95_latency_increase_percent:
            violations.append({"code": "MAX_P95_LATENCY_INCREASE", "actual": latency_increase, "limit": policy.max_p95_latency_increase_percent})
    mean_candidate_cost = sum(candidate_costs) / len(candidate_costs) if candidate_costs else None
    mean_baseline_cost = sum(baseline_costs) / len(baseline_costs) if baseline_costs else None
    cost_increase = _increase_percent(mean_candidate_cost, mean_baseline_cost) if mean_candidate_cost is not None and mean_baseline_cost is not None else None
    if policy.max_candidate_mean_cost_usd is not None:
        if cost_unknown or mean_candidate_cost is None:
            violations.append({"code": "COST_UNKNOWN"})
        elif mean_candidate_cost > policy.max_candidate_mean_cost_usd:
            violations.append({"code": "MAX_CANDIDATE_MEAN_COST", "actual": mean_candidate_cost, "limit": policy.max_candidate_mean_cost_usd})
    if policy.max_cost_increase_percent is not None:
        if cost_unknown or cost_increase is None:
            violations.append({"code": "COST_UNKNOWN"})
        elif cost_increase > policy.max_cost_increase_percent:
            violations.append({"code": "MAX_COST_INCREASE", "actual": cost_increase, "limit": policy.max_cost_increase_percent})
    coverage_failures = any(v["code"] in {"INCOMPLETE_CANDIDATE_EVIDENCE", "INCOMPLETE_BASELINE_EVIDENCE", "CANDIDATE_QUALITY_UNAVAILABLE", "MIN_COMPARABLE_CASES", "COST_UNKNOWN", "INSUFFICIENT_LATENCY_SAMPLES", "MIN_CASES"} for v in violations)
    verdict = "inconclusive" if coverage_failures else ("failed" if violations else "passed")
    classification = "standard"
    if not experiment.baseline_manifest_id:
        classification = "first_publish"
    elif recovered and comparable == 0 and policy.recovery_mode:
        classification = "absolute_quality_recovery"
    return {
        "verdict": verdict, "classification": classification, "violations": violations,
        "coverage": {"cases": snapshot.item_count, "candidate_scored": len(candidate_scores), "comparable": comparable,
            "recovered": recovered, "newly_failed": newly_failed, "incomplete": incomplete, "candidate_failures": candidate_failures},
        "candidate_avg_score": avg_candidate, "paired_avg_score_delta": mean_delta,
        "candidate_p95_latency_ms": candidate_p95, "baseline_p95_latency_ms": baseline_p95,
        "latency_increase_percent": latency_increase, "candidate_mean_cost_usd": mean_candidate_cost,
        "baseline_mean_cost_usd": mean_baseline_cost, "cost_increase_percent": cost_increase,
        "items": items,
    }


def _case_report(row: ExperimentCaseResult | None) -> dict | None:
    if row is None:
        return None
    return {
        "outcome": row.outcome, "execution_success": row.execution_success,
        "run_id": str(row.run_id) if row.run_id else None, "evaluation_status": row.evaluation_status,
        "aggregate_score": row.aggregate_score, "evaluator_results": row.evaluator_results_json or [],
        "incomplete_reason": row.incomplete_reason, "latency_ms": row.latency_ms,
        "total_tokens": row.total_tokens, "cost_usd": row.cost_usd, "pricing_status": row.pricing_status,
        "dispatch_order": row.dispatch_order, "output": row.output_text,
    }


def _knowledge_staleness(db: Session, user_id: UUID, manifest: ExecutionManifest) -> list[dict]:
    from app.services.knowledge_revisions import assert_revision_allowed, get_pointer
    reasons = []
    for descriptor in manifest_dependency_summary(manifest)["knowledge"]:
        try:
            stamp = assert_revision_allowed(db, user_id, UUID(descriptor["revision_id"]))
            if int(stamp.access_generation) != int(descriptor.get("access_generation") or 0):
                reasons.append({"code": "KNOWLEDGE_ACCESS_CHANGED", "revision_id": descriptor["revision_id"]})
            if descriptor.get("scope_kind") == "knowledge_base":
                pointer = get_pointer(db, user_id, knowledge_base_id=UUID(descriptor["scope_id"]))
            else:
                pointer = get_pointer(db, user_id, workflow_id=UUID(descriptor["scope_id"]))
            if pointer and str(pointer.active_revision_id) != descriptor["revision_id"]:
                reasons.append({"code": "KNOWLEDGE_REVISION_CHANGED", "expected": descriptor["revision_id"], "current": str(pointer.active_revision_id)})
        except Exception as exc:  # noqa: BLE001 — preserve structured access loss, never bypass it
            detail = getattr(exc, "detail", None)
            reasons.append({"code": "KNOWLEDGE_UNAVAILABLE", "revision_id": descriptor["revision_id"], "detail": detail})
    return reasons


def check_eligibility(db: Session, user_id: UUID, check: ReleaseCheck, *, for_publish: bool = False) -> dict:
    workflow = _owned_workflow(db, user_id, check.workflow_id)
    reasons: list[dict] = []
    eligibility = "publishable"
    if check.status != "passed":
        reasons.append({"code": "CHECK_NOT_PASSED", "status": check.status})
        eligibility = "not_passed"
    if check.expires_at is None:
        reasons.append({"code": "CHECK_EXPIRED"})
        eligibility = "expired"
    else:
        expiry = check.expires_at.replace(tzinfo=timezone.utc) if check.expires_at.tzinfo is None else check.expires_at
        if expiry <= datetime.now(timezone.utc):
            reasons.append({"code": "CHECK_EXPIRED", "expires_at": expiry.isoformat()})
            eligibility = "expired"
    policy = db.query(ReleasePolicy).filter(ReleasePolicy.workflow_id == check.workflow_id, ReleasePolicy.user_id == user_id).first()
    if policy is None or policy.revision != check.policy_revision or policy.config_hash != check.policy_hash:
        reasons.append({"code": "POLICY_CHANGED", "expected_revision": check.policy_revision, "current_revision": policy.revision if policy else None})
        eligibility = "stale"
    dataset = db.query(models.Dataset).filter(models.Dataset.id == policy.dataset_id if policy else UUID(int=0), models.Dataset.user_id == user_id).first()
    snapshot = db.query(EvaluationSnapshot).filter(EvaluationSnapshot.id == check.evaluation_snapshot_id, EvaluationSnapshot.user_id == user_id).first()
    if snapshot is None or snapshot.content_erased_at is not None:
        reasons.append({"code": "SNAPSHOT_UNAVAILABLE"})
        eligibility = "stale"
    else:
        expected_dataset_id = (check.policy_snapshot_json or {}).get("dataset_id")
        dataset = db.query(models.Dataset).filter(models.Dataset.id == UUID(expected_dataset_id), models.Dataset.user_id == user_id).first()
        if dataset is None:
            reasons.append({"code": "DATASET_UNAVAILABLE"})
            eligibility = "stale"
        elif int(getattr(dataset, "revision", 1)) != snapshot.dataset_revision:
            reasons.append({"code": "DATASET_CHANGED", "expected_revision": snapshot.dataset_revision, "current_revision": int(getattr(dataset, "revision", 1))})
            eligibility = "stale"
    if int(getattr(workflow, "publication_generation", 0)) != check.captured_publication_generation:
        reasons.append({"code": "PUBLICATION_CHANGED", "expected_generation": check.captured_publication_generation, "current_generation": int(getattr(workflow, "publication_generation", 0))})
        eligibility = "stale"
    if workflow.published_version_id != check.baseline_version_id:
        reasons.append({"code": "BASELINE_CHANGED", "expected_version_id": str(check.baseline_version_id) if check.baseline_version_id else None, "current_version_id": str(workflow.published_version_id) if workflow.published_version_id else None})
        eligibility = "stale"
    candidate = db.query(ExecutionManifest).filter(ExecutionManifest.id == check.candidate_manifest_id, ExecutionManifest.user_id == user_id).first()
    if candidate is None:
        reasons.append({"code": "MANIFEST_UNAVAILABLE"})
        eligibility = "stale"
    else:
        expected_manifest_body = {
            "schema_version": candidate.schema_version, "workflow_id": str(candidate.workflow_id),
            "workflow_version_id": str(candidate.workflow_version_id), "graph_hash": candidate.graph_hash,
            "resolved_graph": candidate.resolved_graph_json, "dependencies": candidate.dependencies_json,
            "runtime_fingerprint": candidate.runtime_fingerprint,
        }
        version = db.get(models.WorkflowVersion, candidate.workflow_version_id)
        graph_valid = version is not None and candidate.graph_hash == content_hash(version.graph_json or {})
        if candidate.content_hash != content_hash(expected_manifest_body) or candidate.dependency_hash != content_hash(candidate.dependencies_json) or not graph_valid:
            reasons.append({"code": "MANIFEST_CONTENT_CHANGED"})
            eligibility = "stale"
        else:
            dependency_reasons = assert_manifest_current(db, user_id, candidate)
            if dependency_reasons:
                reasons.extend(dependency_reasons)
                eligibility = "stale"
            knowledge_reasons = _knowledge_staleness(db, user_id, candidate)
            if knowledge_reasons:
                reasons.extend(knowledge_reasons)
                eligibility = "stale"
    if reasons and eligibility == "publishable":
        eligibility = "stale"
    return {"eligibility": eligibility, "publishable": not reasons, "reasons": reasons}


def get_release_check(db: Session, user_id: UUID, workflow_id: UUID, check_id: UUID) -> ReleaseCheck:
    row = db.query(ReleaseCheck).filter(ReleaseCheck.id == check_id, ReleaseCheck.workflow_id == workflow_id, ReleaseCheck.user_id == user_id).first()
    if row is None:
        raise release_error(404, "CHECK_NOT_FOUND", "Release check not found")
    return row


def serialize_release_check(db: Session, user_id: UUID, check: ReleaseCheck, *, include_items: bool = True) -> dict:
    eligibility = check_eligibility(db, user_id, check)
    summary = copy.deepcopy(check.summary_json or {})
    # summary violations are historical; freshness reasons are reported separately above
    return {
        "id": str(check.id), "workflow_id": str(check.workflow_id), "experiment_id": str(check.experiment_id),
        "status": check.status, "eligibility": eligibility["eligibility"], "publishable": eligibility["publishable"],
        "reasons": eligibility["reasons"], "candidate_version_id": str(check.candidate_version_id),
        "baseline_version_id": str(check.baseline_version_id) if check.baseline_version_id else None,
        "candidate_manifest_id": str(check.candidate_manifest_id),
        "baseline_manifest_id": str(check.baseline_manifest_id) if check.baseline_manifest_id else None,
        "evaluation_snapshot_id": str(check.evaluation_snapshot_id), "policy_revision": check.policy_revision,
        "policy_hash": check.policy_hash, "job_id": str(check.job_id) if check.job_id else None,
        "publication_generation": check.captured_publication_generation,
        "baseline_execution": check.baseline_execution, "baseline_unavailability_code": check.baseline_unavailability_code,
        "coverage": summary.get("coverage"), "verdict": summary.get("verdict"), "classification": summary.get("classification"),
        "violations": summary.get("violations") or [], "summary": summary if include_items else {k: v for k, v in summary.items() if k != "items"},
        "expires_at": check.expires_at.isoformat() if check.expires_at else None,
        "published_release_id": str(check.published_release_id) if check.published_release_id else None,
        "created_at": check.created_at.isoformat() if check.created_at else None,
        "completed_at": check.completed_at.isoformat() if check.completed_at else None,
        "report_url": f"/api/workflows/{check.workflow_id}/release-checks/{check.id}",
    }


async def cancel_release_check(db: Session, user_id: UUID, workflow_id: UUID, check_id: UUID) -> ReleaseCheck:
    check = get_release_check(db, user_id, workflow_id, check_id)
    if check.status in TERMINAL_CHECK_STATUSES:
        return check
    if check.cancel_requested_at is None:
        check.cancel_requested_at = datetime.now(timezone.utc)
        db.commit()
    await cancel_evidence_experiment(db, check.experiment_id, reason="cancelled")
    db.refresh(check)
    return check


async def cancel_evidence_experiment(db: Session, experiment_id: UUID, *, reason: str = "cancelled") -> None:
    exp = db.query(models.Experiment).filter(models.Experiment.id == experiment_id).first()
    if not exp:
        return
    exp.status = "cancelled"
    exp.completed_at = datetime.now(timezone.utc)
    exp.summary_json = {**(exp.summary_json or {}), "verdict": "cancelled", "cancellation_reason": reason}
    now = datetime.now(timezone.utc)
    rows = db.query(ExperimentCaseResult).filter(ExperimentCaseResult.experiment_id == exp.id).all()
    for row in rows:
        if row.outcome == "pending":
            row.outcome = "cancelled"
            row.incomplete_reason = reason
            row.completed_at = now
    check = db.query(ReleaseCheck).filter(ReleaseCheck.experiment_id == exp.id).first()
    if check:
        check.status = "cancelled"
        check.completed_at = now
        check.summary_json = exp.summary_json
    db.commit()
    from app.services.executor import cancel_run
    for row in rows:
        if row.run_id:
            try:
                await cancel_run(str(row.run_id))
            except Exception:  # noqa: BLE001 — durable experiment cancellation still wins
                logger.info("Evidence run already terminal", extra={"run_id": str(row.run_id)})


def authorize_publication(db: Session, user_id: UUID, workflow_id: UUID, *, version_id: UUID,
                          release_check_id: UUID, expected_publication_generation: int) -> tuple[ReleaseCheck, ExecutionManifest]:
    """Re-run authoritative checks immediately before the caller's atomic commit.

    This helper performs no publication side effects. The existing publish route
    must call it in the same transaction as workflow/deployment/schedule/audit
    mutations and must create ``WorkflowRelease`` through ``record_publication``.
    """
    workflow = db.query(models.Workflow).filter(models.Workflow.id == workflow_id, models.Workflow.user_id == user_id).with_for_update().first()
    if workflow is None:
        raise release_error(404, "WORKFLOW_NOT_FOUND", "Workflow not found")
    check = db.query(ReleaseCheck).filter(ReleaseCheck.id == release_check_id, ReleaseCheck.workflow_id == workflow_id, ReleaseCheck.user_id == user_id).first()
    if check is None:
        raise release_error(404, "CHECK_NOT_FOUND", "Release check not found")
    if check.published_release_id:
        if str(check.published_release_id) == str(getattr(workflow, "published_release_id", None)) and check.candidate_version_id == version_id:
            manifest = get_execution_manifest(db, user_id, check.candidate_manifest_id, workflow_id=workflow_id)
            return check, manifest
        raise release_error(409, "PUBLICATION_CHANGED", "This check was accepted by an earlier publication")
    if check.candidate_version_id != version_id:
        raise release_error(409, "CHECK_STALE", "Check belongs to a different candidate")
    if int(getattr(workflow, "publication_generation", 0)) != expected_publication_generation:
        raise release_error(409, "PUBLICATION_CHANGED", "Publication generation changed", current={"publication_generation": int(getattr(workflow, "publication_generation", 0))})
    if expected_publication_generation != check.captured_publication_generation:
        raise release_error(409, "PUBLICATION_CHANGED", "Check targeted a different publication generation")
    eligibility = check_eligibility(db, user_id, check, for_publish=True)
    if not eligibility["publishable"]:
        code = "CHECK_EXPIRED" if eligibility["eligibility"] == "expired" else ("CHECK_NOT_PASSED" if eligibility["eligibility"] == "not_passed" else "CHECK_STALE")
        raise release_error(409, code, "Release evidence cannot authorize publication", reasons=eligibility["reasons"], current=eligibility)
    manifest = get_execution_manifest(db, user_id, check.candidate_manifest_id, workflow_id=workflow_id)
    snapshot = get_evaluation_snapshot(db, user_id, check.evaluation_snapshot_id, workflow_id=workflow_id)
    experiment = db.query(models.Experiment).filter(models.Experiment.id == check.experiment_id, models.Experiment.user_id == user_id, models.Experiment.evaluation_snapshot_id == snapshot.id, models.Experiment.dataset_id == snapshot.dataset_id, models.Experiment.candidate_manifest_id == manifest.id).first()
    if experiment is None:
        raise release_error(409, "CHECK_STALE", "Captured evidence artifacts are not bound to this check")
    if manifest.workflow_version_id != check.candidate_version_id:
        raise release_error(409, "CHECK_STALE", "Candidate manifest does not match the accepted version")
    return check, manifest


def record_publication(db: Session, user_id: UUID, workflow: models.Workflow,
                       check: ReleaseCheck, manifest: ExecutionManifest, *, commit: bool = False) -> WorkflowRelease:
    """Insert the accepted immutable release in the caller's publish transaction.

    The caller must first call ``authorize_publication`` and then update the
    existing public version/deployment/schedule projections. Commit defaults to
    false so a later integration failure rolls back every publication mutation.
    """
    generation = int(getattr(workflow, "publication_generation", 0)) + 1
    existing = db.query(WorkflowRelease).filter(WorkflowRelease.release_check_id == check.id).first()
    if existing:
        return existing
    release = WorkflowRelease(
        user_id=user_id, workflow_id=workflow.id, workflow_version_id=check.candidate_version_id,
        execution_manifest_id=manifest.id, release_check_id=check.id,
        policy_snapshot_json=check.policy_snapshot_json, policy_hash=check.policy_hash,
        publication_generation=generation, created_by=user_id, created_at=datetime.now(timezone.utc),
    )
    db.add(release)
    db.flush()
    check.published_release_id = release.id
    check.published_at = datetime.now(timezone.utc)
    # These fields exist after parent integration's shared model migration.
    workflow.published_release_id = release.id
    workflow.publication_generation = generation
    workflow.published_version_id = check.candidate_version_id
    db.flush()
    if commit:
        db.commit()
        db.refresh(release)
    return release


def publish_evaluated_release(db: Session, user_id: UUID, workflow_id: UUID, *, version_id: UUID,
                              release_check_id: UUID, expected_publication_generation: int,
                              apply_publication: Callable[[Session, models.Workflow, models.WorkflowVersion, WorkflowRelease], Any] | None = None) -> dict:
    """Guarded publication helper for parent route integration.

    ``apply_publication`` is an application-owned adapter for its existing
    deployment/schedule/audit behavior. It runs only after authoritative
    eligibility succeeds and inside the same uncommitted transaction. Supplying
    no adapter still updates the workflow pointers and inserts the release; the
    normal app integration should supply it to preserve all existing side effects.
    """
    check, manifest = authorize_publication(db, user_id, workflow_id, version_id=version_id,
        release_check_id=release_check_id, expected_publication_generation=expected_publication_generation)
    if check.published_release_id:
        release = db.query(WorkflowRelease).filter(WorkflowRelease.id == check.published_release_id).first()
        return {"release_id": str(release.id), "execution_manifest_id": str(manifest.id), "release_check_id": str(check.id), "publication_generation": release.publication_generation}
    workflow = db.query(models.Workflow).filter(models.Workflow.id == workflow_id).first()
    version = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == version_id).first()
    release = record_publication(db, user_id, workflow, check, manifest, commit=False)
    if apply_publication:
        apply_publication(db, workflow, version, release)
    db.commit()
    return {
        "workflow_id": str(workflow_id), "published_version_id": str(version_id),
        "published_version_number": version.version_number, "release_id": str(release.id),
        "execution_manifest_id": str(manifest.id), "release_check_id": str(check.id),
        "publication_generation": release.publication_generation,
    }


from app.services.job_queue import create_job
def create_validation(db: Session, *, user_id: UUID, repair_id: UUID, workflow_id: UUID, request: dict[str, Any], focal_policy: dict[str, Any], focal_case_id: str, execution_consent: dict[str, Any] | None = None) -> dict[str, str]:
    if not isinstance(execution_consent, dict) or execution_consent.get("execute_cases") is not True:
        raise release_error(422, "EXECUTION_CONSENT_REQUIRED", "Explicit execution-input and evaluator consent is required")
    routing = {key: value for key, value in request.items() if key in {"kind", "purpose"}}
    if routing and routing != {"kind": "regression", "purpose": "repair_validation"}:
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Repair experiment routing is reserved for repair validation")
    evidence_request = {key: value for key, value in request.items() if key not in {"kind", "purpose"}}
    try:
        parsed = EvidenceExperimentCreate.model_validate(evidence_request)
    except ValidationError as exc:
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Repair validation input does not match the frozen evidence contract") from exc
    snapshot = get_evaluation_snapshot(db, user_id, parsed.evaluation_snapshot_id, workflow_id=workflow_id)
    focal = next((item for item in snapshot.items if str(item.id) == focal_case_id), None)
    if focal is None or focal.origin != "focal":
        raise release_error(422, "FOCAL_CASE_REQUIRED", "The reviewed supplemental case must be the focal case")
    candidate = get_execution_manifest(db, user_id, parsed.candidate_manifest_id, workflow_id=workflow_id)
    if parsed.baseline_manifest_id is None:
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Repair validation requires a paired baseline")
    baseline = get_execution_manifest(db, user_id, parsed.baseline_manifest_id, workflow_id=workflow_id)
    if read_only_preflight(candidate) or read_only_preflight(baseline):
        raise release_error(409, "UNSAFE_EVALUATION", "Repair evidence workflows must be read-only")
    request_data = parsed.model_dump(mode="json")
    if snapshot.item_count < request_data["validation_policy"]["min_cases"]:
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Frozen snapshot has fewer cases than the validation policy")
    experiment = models.Experiment(
        user_id=user_id, workflow_id=workflow_id, dataset_id=snapshot.dataset_id,
        kind="regression", version_id=candidate.workflow_version_id,
        baseline_version_id=baseline.workflow_version_id, status="pending", purpose="repair_validation",
        options_json={"validation_policy": request_data["validation_policy"], "budget": request_data["budget"],
            "repair_focal_policy": {**focal_policy, "focal_case_id": focal_case_id}, "repair_id": str(repair_id)},
        execution_safety_json=request_data["execution_safety"], evaluation_snapshot_id=snapshot.id,
        candidate_manifest_id=candidate.id, baseline_manifest_id=baseline.id, summary_json={},
    )
    db.add(experiment)
    db.flush()
    for snapshot_item in snapshot.items:
        db.add(ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=snapshot_item.id, arm="candidate", outcome="pending"))
        db.add(ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=snapshot_item.id, arm="baseline", outcome="pending"))
    job = create_job(db, job_type="release_check", user_id=user_id, workflow_id=workflow_id,
        payload={"experiment_id": str(experiment.id), "purpose": "repair_validation"}, commit=False)
    db.commit()
    return {"experiment_id": str(experiment.id), "evaluation_snapshot_id": str(snapshot.id),
        "focal_case_id": focal_case_id, "job_id": str(job.id) if job else None}


def get_validation_result(db: Session, *, user_id: UUID, experiment_id: str, repair_validation=None) -> dict[str, Any]:
    exp = db.query(models.Experiment).filter(models.Experiment.id == UUID(experiment_id), models.Experiment.user_id == user_id).first()
    if exp is None:
        raise release_error(404, "EXPERIMENT_NOT_FOUND", "Repair validation not found")
    if exp.status in {"pending", "running"}:
        return {"status": exp.status, "complete": False, "classification": "incomplete", "reasons": ["Validation is not terminal"]}
    reduction = exp.summary_json or reduce_evidence(db, exp)
    focal_policy = (exp.options_json or {}).get("repair_focal_policy") or {}
    focal = next((item for item in reduction.get("items") or [] if item["snapshot_item_id"] == focal_policy.get("focal_case_id")), None)
    if exp.status in {"cancelled", "inconclusive"} or reduction.get("verdict") in {"cancelled", "inconclusive"} or focal is None or exp.status == "inconclusive":
        return {**reduction, "status": exp.status, "complete": exp.status in {"cancelled", "inconclusive", "failed", "completed"},
            "passed": False, "adoptable": False, "classification": "incomplete", "focal": focal,
            "reasons": reduction.get("violations") or []}
    passed = reduction.get("verdict") == "passed"
    if focal:
        score = (focal.get("candidate") or {}).get("aggregate_score")
        baseline_score = (focal.get("baseline") or {}).get("aggregate_score")
        if score is not None and score < focal_policy.get("focal_min_score", 4.0):
            passed = False
        if baseline_score is not None and score is not None and baseline_score < focal_policy.get("focal_min_score", 4.0) and score - baseline_score < focal_policy.get("focal_min_improvement", 0.5):
            passed = False
    complete = exp.status not in {"pending", "running"} and bool(focal)
    classification = "incomplete"
    if complete:
        if not passed:
            classification = "regressed" if reduction.get("violations") else "target_not_met"
        elif (focal.get("baseline") or {}).get("execution_success") is False:
            classification = "validated_recovery"
        elif (focal.get("baseline") or {}).get("aggregate_score", 0) < focal_policy.get("focal_min_score", 4.0):
            classification = "improved"
        else:
            classification = "already_satisfied"
    return {**reduction, "status": exp.status, "complete": complete, "passed": passed and complete, "adoptable": passed and complete, "classification": classification, "focal": focal, "reasons": reduction.get("violations") or []}


async def cancel_validation(db: Session, *, user_id: UUID, experiment_id: str) -> dict[str, Any]:
    experiment = db.query(models.Experiment).filter(
        models.Experiment.id == UUID(experiment_id),
        models.Experiment.user_id == user_id,
        models.Experiment.purpose == "repair_validation",
    ).first()
    if experiment is None:
        raise release_error(404, "EXPERIMENT_NOT_FOUND", "Repair validation not found")
    await cancel_evidence_experiment(db, experiment.id, reason="cancelled")
    return {"status": "cancelled", "experiment_id": str(experiment.id)}
