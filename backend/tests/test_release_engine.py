from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.db import models
from app.db.database import SessionLocal
from app.db.release_models import ExperimentCaseResult
from app.schemas.release import ReleaseThresholds
from app.services.evaluation_snapshots import create_evaluation_snapshot
from app.services.execution_manifests import content_hash, create_execution_manifest
from app.services.release_engine import (
    authorize_publication, check_eligibility, create_release_check, put_release_policy, reduce_evidence,
)
from tests.conftest import valid_graph


def _workflow(db, *, published=False):
    user_id = uuid.uuid4()
    workflow = models.Workflow(user_id=user_id, name="release-test")
    db.add(workflow)
    db.flush()
    graph = valid_graph([
        {"id": "set", "data": {"nodeType": "set_fields", "label": "Set", "setFields": {"answer": "{{input}}"}}},
    ])
    first = models.WorkflowVersion(workflow_id=workflow.id, version_number=1, graph_json=graph, graph_hash=content_hash(graph))
    db.add(first)
    db.flush()
    workflow.draft_version_id = first.id
    if published:
        workflow.published_version_id = first.id
    dataset = models.Dataset(user_id=user_id, workflow_id=workflow.id, name="golden", revision=1)
    db.add(dataset)
    db.flush()
    return user_id, workflow, first, dataset


def _case(dataset, text, expected):
    return models.DatasetItem(dataset_id=dataset.id, input_text=text, expected_output=expected)


def _exact_config():
    return {
        "evaluators": [{"key": "correctness", "eval_type": "exact", "required": True}],
        "aggregation_weights": {"correctness": 1.0},
    }


def _policy(db, user_id, workflow, dataset, **overrides):
    thresholds = {
        "min_cases": 1, "min_comparable_cases": 1,
        "min_candidate_avg_score": 4, "min_candidate_case_score": 3,
        "max_eval_drop": 0.25, "max_case_eval_drop": 1,
        "max_candidate_failure_rate": 0.0, "max_new_failure_cases": 0,
        **overrides,
    }
    return put_release_policy(db, user_id, workflow.id, {
        "expected_revision": 0, "dataset_id": str(dataset.id), "evaluator_config": _exact_config(),
        "thresholds": thresholds, "execution_safety": {"mode": "read_only"},
        "budget": {"max_total_tokens": 10_000, "timeout_seconds": 900}, "max_age_seconds": 86400,
    })


def test_snapshot_hash_is_ordered_immutable_and_revision_checked():
    db = SessionLocal()
    try:
        user_id, workflow, _version, dataset = _workflow(db)
        first = _case(dataset, "one", "1")
        second = _case(dataset, "two", "2")
        db.add_all([first, second])
        db.commit()
        payload = {"dataset_id": str(dataset.id), "expected_dataset_revision": 1, "evaluator_config": _exact_config(), "supplemental_cases": []}
        snapshot = create_evaluation_snapshot(db, user_id, workflow.id, payload)
        first_read = [row.input_text for row in snapshot.items]
        first_hash = snapshot.content_hash
        assert first_read == ["one", "two"]
        assert len({row.content_hash for row in snapshot.items}) == 2
        repeated = create_evaluation_snapshot(db, user_id, workflow.id, payload)
        assert repeated.id == snapshot.id
        assert [row.input_text for row in repeated.items] == first_read
        assert db.get(models.Dataset, dataset.id).revision == 1
        first.input_text = "changed"
        first.expected_output = "changed"
        dataset.revision += 1
        db.commit()
        db.refresh(snapshot)
        assert [row.input_text for row in snapshot.items] == first_read
        assert snapshot.content_hash == first_hash
        with pytest.raises(Exception) as caught:
            create_evaluation_snapshot(db, user_id, workflow.id, payload)
        assert caught.value.status_code == 409
        assert caught.value.detail["code"] == "DATASET_CHANGED"
    finally:
        db.close()


def test_manifest_hash_materializes_prompt_and_rejects_fallback():
    db = SessionLocal()
    try:
        user_id, workflow, version, _dataset = _workflow(db)
        prompt = models.Prompt(user_id=user_id, name="answer", current_version=1)
        db.add(prompt)
        db.flush()
        prompt_version = models.PromptVersion(prompt_id=prompt.id, version=1, template="Answer exactly", variables=[])
        db.add(prompt_version)
        db.commit()
        node = {"id": "agent", "data": {"nodeType": "agent", "label": "Agent", "provider": "google", "model": "gemini-test", "promptRef": {"prompt_id": str(prompt.id)}, "instruction": "inline fallback"}}
        version.graph_json = valid_graph([node])
        db.commit()
        manifest = create_execution_manifest(db, user_id, workflow.id, version.id)
        agent = next(row for row in manifest.resolved_graph_json["nodes"] if row["id"] == "agent")
        assert agent["data"]["instruction"] == "Answer exactly"
        assert manifest.dependencies_json["nodes"][1]["prompt"]["prompt_version_id"] == str(prompt_version.id)
        assert manifest.content_hash == create_execution_manifest(db, user_id, workflow.id, version.id).content_hash
        db.delete(prompt_version)
        db.commit()
        with pytest.raises(Exception) as caught:
            create_execution_manifest(db, user_id, workflow.id, version.id)
        assert caught.value.status_code == 409
        assert caught.value.detail["code"] == "DEPENDENCY_UNAVAILABLE"
    finally:
        db.close()


def test_eligibility_requires_fresh_policy_dataset_generation_and_pass():
    db = SessionLocal()
    try:
        user_id, workflow, version, dataset = _workflow(db)
        db.add(_case(dataset, "one", "1"))
        db.commit()
        policy = _policy(db, user_id, workflow, dataset, min_comparable_cases=0, recovery_mode=True)
        check = create_release_check(db, user_id, workflow.id, version_id=version.id,
            expected_publication_generation=0, expected_policy_revision=policy.revision, idempotency_key="freshness")
        check.status = "passed"
        check.expires_at = datetime.now(timezone.utc) + timedelta(hours=1)
        check.summary_json = {"verdict": "passed"}
        db.commit()
        assert check_eligibility(db, user_id, check)["publishable"] is True
        dataset.revision += 1
        db.commit()
        stale = check_eligibility(db, user_id, check)
        assert stale["publishable"] is False
        assert any(row["code"] == "DATASET_CHANGED" for row in stale["reasons"])
        with pytest.raises(Exception) as caught:
            authorize_publication(db, user_id, workflow.id, version_id=version.id,
                release_check_id=check.id, expected_publication_generation=0)
        assert caught.value.detail["code"] == "CHECK_STALE"
        assert workflow.published_version_id is None
    finally:
        db.close()


def _experiment_with_results(db, *, baseline_failed=False, candidate_scores=(5.0,), baseline_scores=(5.0,), missing_score=False):
    user_id, workflow, candidate_version, dataset = _workflow(db, published=False)
    db.add(_case(dataset, "one", "1"))
    db.commit()
    snapshot = create_evaluation_snapshot(db, user_id, workflow.id, {
        "dataset_id": str(dataset.id), "expected_dataset_revision": 1,
        "evaluator_config": _exact_config(), "supplemental_cases": [],
    })
    candidate = create_execution_manifest(db, user_id, workflow.id, candidate_version.id)
    baseline_version = models.WorkflowVersion(workflow_id=workflow.id, version_number=2, graph_json=candidate_version.graph_json, graph_hash=candidate_version.graph_hash)
    db.add(baseline_version)
    db.flush()
    baseline = create_execution_manifest(db, user_id, workflow.id, baseline_version.id)
    experiment = models.Experiment(
        user_id=user_id, workflow_id=workflow.id, dataset_id=dataset.id, kind="regression",
        version_id=candidate_version.id, baseline_version_id=baseline_version.id, purpose="repair_validation", status="running",
        options_json={"validation_policy": {
            "min_cases": 1, "min_comparable_cases": 0 if baseline_failed else 1,
            "min_candidate_avg_score": 4, "min_candidate_case_score": 3,
            "max_eval_drop": 0.25, "max_case_eval_drop": 1,
            "max_candidate_failure_rate": 0, "max_new_failure_cases": 0,
            "recovery_mode": baseline_failed,
        }}, evaluation_snapshot_id=snapshot.id, candidate_manifest_id=candidate.id, baseline_manifest_id=baseline.id,
    )
    db.add(experiment)
    db.flush()
    item = snapshot.items[0]
    candidate_row = ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=item.id, arm="candidate",
        outcome="incomplete" if missing_score else "completed", execution_success=True,
        evaluation_status="incomplete" if missing_score else "scored", output_text="1",
        incomplete_reason="missing_score" if missing_score else None,
        aggregate_score=None if missing_score else candidate_scores[0], evaluator_results_json=[{"key": "correctness", "required": True, "passed": not missing_score and candidate_scores[0] >= 3, "score": candidate_scores[0]}])
    db.add(candidate_row)
    if baseline_failed:
        baseline_row = ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=item.id, arm="baseline",
            outcome="failed", execution_success=False, evaluation_status="not_applicable", incomplete_reason="baseline_workflow_failed")
    else:
        baseline_row = ExperimentCaseResult(experiment_id=experiment.id, snapshot_item_id=item.id, arm="baseline",
            outcome="completed", execution_success=True, evaluation_status="scored", output_text="1",
            aggregate_score=baseline_scores[0], evaluator_results_json=[{"key": "correctness", "required": True, "passed": True, "score": baseline_scores[0]}])
    db.add(baseline_row)
    db.commit()
    return experiment


def test_verdict_recovery_missing_scores_and_deterministic_assertions():
    db = SessionLocal()
    try:
        recovery = _experiment_with_results(db, baseline_failed=True)
        result = reduce_evidence(db, recovery)
        assert result["verdict"] == "passed"
        assert result["classification"] == "absolute_quality_recovery"
        assert result["coverage"]["recovered"] == 1
        assert result["paired_avg_score_delta"] is None
        db.query(ExperimentCaseResult).filter(ExperimentCaseResult.experiment_id == recovery.id).delete()
        db.delete(recovery)

        missing = _experiment_with_results(db, missing_score=True)
        result = reduce_evidence(db, missing)
        assert result["verdict"] == "inconclusive"
        assert any(row["code"] == "INCOMPLETE_CANDIDATE_EVIDENCE" for row in result["violations"])
        db.query(ExperimentCaseResult).filter(ExperimentCaseResult.experiment_id == missing.id).delete()
        db.delete(missing)

        regressed = _experiment_with_results(db, candidate_scores=(1.0,), baseline_scores=(5.0,))
        result = reduce_evidence(db, regressed)
        assert result["verdict"] == "failed"
        assert any(row["code"] == "MAX_CASE_EVAL_DROP" for row in result["violations"])
        assert any(row["code"] == "DETERMINISTIC_ASSERTION_FAILED" for row in result["violations"])
    finally:
        db.close()


def test_first_publish_recovery_threshold_requires_explicit_mode():
    with pytest.raises(ValueError):
        ReleaseThresholds.model_validate({"min_comparable_cases": 0, "recovery_mode": False})
    assert ReleaseThresholds.model_validate({"min_comparable_cases": 0, "recovery_mode": True}).min_comparable_cases == 0
