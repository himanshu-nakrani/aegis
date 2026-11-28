"""Freeze and reduce paired evidence without consulting mutable authoring data."""

from copy import deepcopy
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.db import models
from app.services.draft_graph import graph_hash
from app.services.eval_deterministic import evaluate_exact

POLICY = "paired_exact_v2"
MAX_CASES = 100
MAX_CASE_CHARS = 32_000


class ExactBudget(BaseModel):
    model_config = ConfigDict(extra="forbid")

    timeout_seconds: int = Field(900, strict=True, ge=1, le=900)
    max_total_tokens: int = Field(0, strict=True, ge=0, le=100_000)
    max_total_cost_usd: float | None = Field(None, strict=True, ge=0, le=5, allow_inf_nan=False)


def freeze_exact_cases(
    db: Session, *, run: models.WorkflowRun, workflow: models.Workflow,
    expected_output: str | None, dataset_id: UUID | None, dataset_revision: int | None,
    fixture_set: models.EvaluationFixtureSet | None = None,
    budget: ExactBudget | None = None,
) -> tuple[models.EvaluationSnapshot, list[models.EvaluationSnapshotItem]]:
    focal = {"input": run.input_text, "expected": expected_output}
    cases = [(run.id, "repair_focal", focal, {"expectation_origin": "human" if expected_output is not None else None})]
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
        ).limit(MAX_CASES + 1).all()
        if len(rows) >= MAX_CASES:
            raise HTTPException(422, {"code": "case_limit", "max_cases": MAX_CASES})
        for row in rows:
            tags = deepcopy(row.tags or {})
            source_id = tags.get("source_run")
            case = {"input": row.input_text, "expected": row.expected_output}
            if source_id == str(run.id) and case == focal:
                continue
            cases.append((
                None, "regression", case,
                {"dataset_item_id": str(row.id), "tags": tags},
            ))
    for _, _, case, _ in cases:
        if len(case["input"]) > MAX_CASE_CHARS or len(case["expected"] or "") > MAX_CASE_CHARS:
            raise HTTPException(422, {"code": "case_content_limit"})
    plan = {
        "policy": POLICY,
        "evaluator": "exact",
        "min_cases": 2,
        "min_comparable_cases": 1,
        "execution_safety": "fixtures" if fixture_set else "read_only",
        "fixture_set_id": str(fixture_set.id) if fixture_set else None,
        "fixture_hash": fixture_set.content_hash if fixture_set else None,
        "budget": (budget or ExactBudget()).model_dump(),
    }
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


def score_pair(item: models.EvaluationSnapshotItem, outputs: dict[str, str], order: list[str]) -> dict:
    scores = {arm: evaluate_exact(output, item.expected_output) for arm, output in outputs.items()}
    base_score = scores["base"]["aggregate_score"]
    candidate_score = scores["candidate"]["aggregate_score"]
    return {
        "ordinal": item.ordinal, "origin": item.origin,
        "input": item.input_text, "expected_output": item.expected_output,
        "base_output": outputs["base"], "candidate_output": outputs["candidate"],
        "base_score": base_score, "candidate_score": candidate_score,
        "delta": candidate_score - base_score, "dispatch_order": order,
    }


def reduce_exact_pairs(plan: dict, cases: list[dict], *, planned: int) -> tuple[str, dict]:
    summary = {
        "publishable": False, "comparison_policy": plan["policy"],
        "planned_cases": planned, "comparable_cases": len(cases),
        "regression_cases": planned - 1, "cases": cases,
    }
    if cases and cases[0]["ordinal"] == 1:
        summary.update({key: cases[0][key] for key in (
            "base_output", "candidate_output", "base_score", "candidate_score", "delta",
        )})
    if len(cases) != planned:
        return "incomplete", dict(summary, reason="incomplete_coverage")
    regressions = [case["ordinal"] for case in cases[1:] if case["delta"] < 0]
    if regressions:
        return "regressed", dict(summary, reason="regression_detected", regressed_cases=regressions)
    if any(case["candidate_score"] < 5 for case in cases):
        return "failed", dict(summary, reason="target_not_met")
    if cases[0]["delta"] == 0:
        return "already_satisfied", dict(summary, reason="original_issue_not_reproduced")
    if planned < plan["min_cases"]:
        return "incomplete", dict(summary, reason="regression_coverage_missing")
    return "passed", summary
