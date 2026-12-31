"""Freeze and reduce paired evidence without consulting mutable authoring data."""

from copy import deepcopy
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.db import models
from app.services.draft_graph import graph_hash
from app.services.eval_deterministic import evaluate_exact, evaluate_json_schema

POLICY = "paired_repair_v3"
Evaluator = Literal["exact", "valid_json"]
ComparisonMode = Literal["paired", "absolute_recovery"]
MAX_CASES = 100
MAX_CASE_CHARS = 32_000
MAX_HISTORY_TURNS = 50
MAX_HISTORY_CHARS = 32_000


class ExactBudget(BaseModel):
    model_config = ConfigDict(extra="forbid")

    timeout_seconds: int = Field(900, strict=True, ge=1, le=900)
    max_total_tokens: int = Field(0, strict=True, ge=0, le=100_000)
    max_total_cost_usd: float | None = Field(None, strict=True, ge=0, le=5, allow_inf_nan=False)


def assert_no_authoring_preview(run: models.WorkflowRun) -> None:
    if run.authoring_overrides_json:
        raise HTTPException(422, {"code": "authoring_preview_not_evidence"})


def preview_session_history(run: models.WorkflowRun) -> dict:
    history = (run.metrics_json or {}).get("session_history")
    if not run.session_id:
        return {"available": False, "session_scoped": False, "history": [], "history_hash": None}
    if (
        not isinstance(history, list)
        or len(history) > MAX_HISTORY_TURNS
        or any(not isinstance(turn, dict) or any(
            not isinstance(turn.get(key), str) for key in ("input", "output")
        ) for turn in history)
        or any(
            (node.get("data") or {}).get("nodeType") in {"kb_retrieve", "sub_workflow"}
            for node in run.version.graph_json.get("nodes", [])
        )
    ):
        return {"available": False, "session_scoped": True, "history": [], "history_hash": None}
    bounded = [{"input": turn["input"], "output": turn["output"]} for turn in history]
    if sum(len(turn["input"]) + len(turn["output"]) for turn in bounded) > MAX_HISTORY_CHARS:
        return {"available": False, "session_scoped": True, "history": [], "history_hash": None}
    return {
        "available": True, "session_scoped": True, "history": bounded,
        "history_hash": graph_hash({"run_id": str(run.id), "history": bounded}),
    }


def collect_cases(
    db: Session, *, run: models.WorkflowRun | None, workflow: models.Workflow,
    expected_output: str | None, dataset_id: UUID | None, dataset_revision: int | None,
    history_hash: str | None = None,
    evaluator: Evaluator = "exact",
) -> tuple[list[tuple], dict]:
    """Return the ordered cases a snapshot would freeze, and the run's session history."""
    history = preview_session_history(run) if run is not None else {"history_hash": None, "session_scoped": False}
    if run is not None:
        assert_no_authoring_preview(run)
    if history_hash is not None and history_hash != history["history_hash"]:
        raise HTTPException(409, {"code": "session_context_changed"})
    focal = {"input": run.input_text, "expected": expected_output if evaluator == "exact" else None} if run else None
    cases = [(run.id, "repair_focal", focal, {
        "expectation_origin": "human" if focal["expected"] is not None else None,
        "session_history": history["history"] if history_hash else [],
        "session_context": "frozen" if history_hash else "context_free",
        "historically_session_scoped": history["session_scoped"],
    })] if run else []
    if dataset_id is not None:
        dataset = db.query(models.Dataset).filter_by(
            id=dataset_id, user_id=workflow.user_id, workflow_id=workflow.id,
        ).first()
        if dataset is None:
            raise HTTPException(404, "Dataset not found")
        # Lock and compare in one statement on SQLite as well as Postgres.
        matched = db.execute(
            update(models.Dataset)
            .where(models.Dataset.id == dataset_id, models.Dataset.revision == dataset_revision)
            .values(revision=models.Dataset.revision)
        ).rowcount
        if matched != 1:
            raise HTTPException(409, {"code": "dataset_changed"})
        rows = db.query(models.DatasetItem).filter_by(dataset_id=dataset_id).order_by(
            models.DatasetItem.created_at, models.DatasetItem.id,
        ).yield_per(MAX_CASES + 1)
        for row in rows:
            tags = deepcopy(row.tags or {})
            source_id = tags.get("source_run")
            if isinstance(source_id, str):
                try:
                    provenance_id = UUID(source_id)
                except ValueError:
                    provenance_id = None
                if provenance_id:
                    provenance = db.query(models.WorkflowRun).join(models.WorkflowVersion).filter(
                        models.WorkflowRun.id == provenance_id, models.WorkflowVersion.workflow_id == workflow.id,
                    ).first()
                    if provenance:
                        assert_no_authoring_preview(provenance)
            case = {"input": row.input_text, "expected": row.expected_output if evaluator == "exact" else None}
            if run and source_id == str(run.id) and case == focal and not history_hash:
                continue
            cases.append((
                None, "regression", case,
                {"dataset_item_id": str(row.id), "tags": tags},
            ))
            if len(cases) > MAX_CASES:
                raise HTTPException(422, {"code": "case_limit", "max_cases": MAX_CASES})
    for _, _, case, _ in cases:
        if len(case["input"]) > MAX_CASE_CHARS or len(case["expected"] or "") > MAX_CASE_CHARS:
            raise HTTPException(422, {"code": "case_content_limit"})
    if not cases:
        raise HTTPException(422, {"code": "evaluation_cases_missing"})
    return cases, history


def freeze_exact_cases(
    db: Session, *, run: models.WorkflowRun | None, workflow: models.Workflow,
    expected_output: str | None, dataset_id: UUID | None, dataset_revision: int | None,
    fixture_set: models.EvaluationFixtureSet | None = None,
    budget: ExactBudget | None = None,
    history_hash: str | None = None,
    evaluator: Evaluator = "exact",
    mode: ComparisonMode = "paired",
    purpose: str = "repair_validation",
    release_binding: dict | None = None,
) -> tuple[models.EvaluationSnapshot, list[models.EvaluationSnapshotItem]]:
    cases, history = collect_cases(
        db, run=run, workflow=workflow, expected_output=expected_output, dataset_id=dataset_id,
        dataset_revision=dataset_revision, history_hash=history_hash, evaluator=evaluator,
    )
    reuse_count = 0
    if dataset_id is not None:
        reuse_count = db.query(models.EvaluationSnapshot).filter_by(
            workflow_id=workflow.id, dataset_id=dataset_id,
        ).count()
    plan = {
        "policy": POLICY,
        "evaluator": evaluator,
        "mode": mode,
        "min_cases": 2,
        "min_comparable_cases": 0 if mode == "absolute_recovery" else 1,
        "candidate_threshold": 5,
        "execution_safety": "fixtures" if fixture_set else "read_only",
        "fixture_set_id": str(fixture_set.id) if fixture_set else None,
        "fixture_hash": fixture_set.content_hash if fixture_set else None,
        "budget": (budget or ExactBudget()).model_dump(),
        "session_context": "frozen" if history_hash else "context_free",
        "historically_session_scoped": history["session_scoped"],
        "purpose": purpose,
        "selection": {
            "focal_used_during_repair": run is not None,
            "prior_dataset_snapshots": reuse_count,
        },
    }
    if release_binding is not None:
        plan["release_binding"] = release_binding
    snapshot = models.EvaluationSnapshot(
        user_id=workflow.user_id, workflow_id=workflow.id,
        dataset_id=dataset_id, dataset_revision=dataset_revision,
        content_hash=graph_hash({"plan": plan, "cases": cases}),
        plan_json=plan, item_count=len(cases),
    )
    db.add(snapshot)
    db.flush()
    items = []
    for ordinal, (source_id, origin, case, metadata) in enumerate(cases, start=1):
        item = models.EvaluationSnapshotItem(
            snapshot_id=snapshot.id, ordinal=ordinal, source_run_id=source_id,
            origin=origin, input_text=case["input"], expected_output=case["expected"],
            content_hash=graph_hash({"case": case, "metadata": metadata}), case_metadata_json=metadata,
        )
        items.append(item)
    db.add_all(items)
    db.flush()
    return snapshot, items


def score_pair(plan: dict, item: models.EvaluationSnapshotItem, outputs: dict[str, str | None], order: list[str]) -> dict:
    def score(output: str | None) -> float | None:
        if output is None:
            return None
        result = (
            evaluate_json_schema(output) if plan["evaluator"] == "valid_json"
            else evaluate_exact(output, item.expected_output)
        )
        return result["aggregate_score"]

    base_score = score(outputs["base"])
    candidate_score = score(outputs["candidate"])
    metadata = item.case_metadata_json or {}
    return {
        "ordinal": item.ordinal, "origin": item.origin,
        "input": item.input_text, "expected_output": item.expected_output,
        "base_output": outputs["base"], "candidate_output": outputs["candidate"],
        "base_score": base_score, "candidate_score": candidate_score,
        "delta": candidate_score - base_score if base_score is not None and candidate_score is not None else None,
        "dispatch_order": order,
        "base_execution_success": outputs["base"] is not None,
        "candidate_execution_success": outputs["candidate"] is not None,
        "base_content_status": "NOT_APPLICABLE" if base_score is None else "SCORED",
        "base_content_reason": (
            "no_published_baseline" if plan.get("release_binding", {}).get("first_release") else "baseline_workflow_failed"
        ) if base_score is None else None,
        "candidate_content_status": "NOT_APPLICABLE" if candidate_score is None else "SCORED",
        "session_context": metadata.get("session_context", "context_free"),
        "historically_session_scoped": metadata.get("historically_session_scoped", False),
    }


def reduce_exact_pairs(plan: dict, cases: list[dict], *, planned: int) -> tuple[str, dict]:
    comparable = [case for case in cases if case["delta"] is not None]
    release_check = plan.get("purpose") == "release_check"
    dataset_comparison = release_check or plan.get("purpose") == "analysis"
    first_release = release_check and plan["release_binding"]["first_release"]
    planned_arms = planned if first_release else 2 * planned
    scored_arms = sum(sum(case[f"{arm}_score"] is not None for arm in ("base", "candidate")) for case in cases)
    baseline_na = 0 if first_release else sum(case["base_score"] is None for case in cases)
    summary = {
        "publishable": False, "comparison_policy": plan["policy"],
        "planned_cases": planned, "comparable_cases": len(comparable),
        "regression_cases": planned if dataset_comparison else planned - 1, "cases": cases,
        "evaluator": plan["evaluator"], "comparison_mode": plan.get("mode", "paired"),
        "purpose": plan.get("purpose", "repair_validation"),
        "coverage": {
            "planned_arms": planned_arms, "finished_arms": len(cases) * (1 if first_release else 2),
            "required_applicable_arms": planned_arms - baseline_na,
            "scored_applicable_arms": scored_arms, "baseline_not_applicable": baseline_na,
            "comparable_regression_cases": sum(case["origin"] == "regression" for case in comparable),
        },
        "execution_safety": plan.get("execution_safety"),
        "selection": plan.get("selection"),
    }
    if plan["evaluator"] == "valid_json":
        summary["reference_notice"] = "No reference answer; limited correctness evidence"
    if not dataset_comparison and cases and cases[0]["ordinal"] == 1:
        summary.update({key: cases[0][key] for key in (
            "base_output", "candidate_output", "base_score", "candidate_score", "delta",
        )})
    if len(cases) != planned:
        return "incomplete", dict(summary, reason="incomplete_coverage")
    regressions = [
        case["ordinal"] for case in (cases if dataset_comparison else cases[1:])
        if case["base_score"] is not None and (case["delta"] is None or case["delta"] < 0)
    ]
    if regressions:
        return "regressed", dict(summary, reason="regression_detected", regressed_cases=regressions)
    if any(case["candidate_score"] is None or case["candidate_score"] < plan.get("candidate_threshold", 5) for case in cases):
        return "failed", dict(summary, reason="target_not_met")
    if dataset_comparison:
        if planned < plan["min_cases"] or (not first_release and len(comparable) != planned):
            return "incomplete", dict(summary, reason="regression_coverage_missing")
        return "passed", dict(summary, classification="release_check_passed" if release_check else "analysis_passed")
    if cases[0]["base_score"] is None:
        if len(comparable) < plan["min_comparable_cases"] or planned < plan["min_cases"]:
            return "incomplete", dict(summary, reason="regression_coverage_missing")
        summary.update(
            classification="validated_recovery",
            recovery_notice="Execution restored; focal quality delta unavailable",
        )
        if not comparable:
            summary.update(classification="absolute_only_recovery",
                           comparison_notice="Absolute-only recovery; no paired quality comparison")
        return "passed", summary
    if cases[0]["delta"] == 0:
        return "already_satisfied", dict(summary, reason="original_issue_not_reproduced")
    if planned < plan["min_cases"]:
        return "incomplete", dict(summary, reason="regression_coverage_missing")
    return "passed", summary
