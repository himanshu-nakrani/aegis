"""Create a real captured example and pass it through the publication gate.

Every candidate is the exact immutable version requested by the calling test.
A real capture run supplies the expectation; a separate real evidence run
produces the verdict. Only external provider calls use an offline model.
No release status, expiry, candidate graph, hash or authorization is written.
"""
from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from uuid import UUID

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types


class OfflineEvidenceModel(BaseLlm):
    """Offline external response; workflow and evaluator run normally."""
    async def generate_content_async(self, llm_request, stream=False):
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="fixture model output")]))


def _input_for(version) -> str:
    graph = json.dumps(version.graph_json)
    if "{{input.message}}" in graph:
        return json.dumps({"message": "fixture message"})
    if "{{input.topic}}" in graph:
        return json.dumps({"topic": "fixture topic"})
    if any(node.get("data", {}).get("toolType") == "calculator" for node in version.graph_json["nodes"]):
        return "2+3"
    return "fixture input"


@contextmanager
def _offline_provider():
    from app.services import compiler
    original = compiler.build_adk_model
    compiler.build_adk_model = lambda _provider: OfflineEvidenceModel(model="offline-evidence")
    try:
        yield
    finally:
        compiler.build_adk_model = original


def _run_async(awaitable) -> None:
    # MCP's JSON-RPC TestClient dispatch owns a loop in the calling thread.
    # Run capture/evidence in an independent thread and surface its real error.
    async def wait() -> None:
        await awaitable
    with ThreadPoolExecutor(max_workers=1) as executor:
        executor.submit(lambda: asyncio.run(wait())).result()


def publish_version_direct(client, workflow_id: str, version_id: str, *, session_factory=None) -> dict:
    from app.config import settings
    from app.db import database, models
    from app.db.release_models import ReleaseCheck, ReleasePolicy
    from app.services import evaluation_snapshots, executor, job_queue, release_engine
    from app.services.dataset_service import copy_runs
    from app.services.release_engine import check_eligibility, create_release_check, put_release_policy

    factory = session_factory or database.SessionLocal
    with factory(expire_on_commit=False) as db:
        workflow = db.get(models.Workflow, UUID(workflow_id))
        assert workflow is not None, "Publication fixture workflow does not exist"
        version = db.get(models.WorkflowVersion, UUID(version_id))
        assert version is not None, "Publication fixture version does not exist"
        user_id = workflow.user_id
        generation = workflow.publication_generation
        input_text = _input_for(version)
        capture = models.WorkflowRun(
            workflow_version_id=version.id, input_text=input_text, status="pending",
            metrics_json={"fixture_capture_run": True},
        )
        db.add(capture)
        db.commit()
        capture_id = capture.id

    replacements = {}
    for module in (release_engine, executor, job_queue, evaluation_snapshots):
        if hasattr(module, "SessionLocal"):
            replacements[(module, "SessionLocal")] = module.SessionLocal
            module.SessionLocal = lambda **kwargs: factory(**kwargs)
    old_mode = settings.run_execution_mode
    settings.run_execution_mode = "inline"
    with _offline_provider():
        try:
            _run_async(executor.execute_run(capture_id))
            with factory(expire_on_commit=False) as db:
                capture = db.get(models.WorkflowRun, capture_id)
                assert capture.status == "completed" and capture.final_output is not None, capture.final_output
                assert capture.workflow_version_id == UUID(version_id)
                dataset = models.Dataset(user_id=user_id, workflow_id=UUID(workflow_id), name="Publication fixture captured cases", revision=1)
                db.add(dataset)
                db.flush()
                items, _ = copy_runs(db, dataset, [capture], source="publication_fixture")
                assert len(items) == 1
                db.commit()
                policy_row = db.query(ReleasePolicy).filter(ReleasePolicy.workflow_id == UUID(workflow_id), ReleasePolicy.user_id == user_id).first()
                policy = put_release_policy(db, user_id, UUID(workflow_id), {
                    "expected_revision": policy_row.revision if policy_row else 0,
                    "dataset_id": str(dataset.id),
                    "evaluator_config": {
                        "evaluators": [{"key": "correctness", "eval_type": "exact", "required": True, "reference_required": True}],
                        "aggregation_weights": {"correctness": 1.0},
                    },
                    "thresholds": {
                        "min_cases": 1, "min_candidate_avg_score": 1, "min_candidate_case_score": 1,
                        "min_comparable_cases": 0, "recovery_mode": True, "allow_unavailable_baseline": True,
                    },
                    "execution_safety": {"mode": "read_only"},
                    "budget": {"max_total_tokens": 1000, "max_total_cost_usd": 1, "timeout_seconds": 120},
                    "max_age_seconds": 86400,
                })
                # Preserve session/memory provenance only as a separately sealed
                # supplemental case. Dataset cases satisfy the release minimum;
                # no session values are read from production workflow memory.
                history = (capture.metrics_json or {}).get("workflow_context", {}).get("session_history") or []
                extra = [{
                    "source_run_id": str(capture_id), "input_text": input_text,
                    "expected_output": capture.final_output, "expected_output_source": "human",
                    "session_context": history,
                }]
                original_snapshot = release_engine.create_evaluation_snapshot
                def fixture_snapshot(db, uid, wid, payload, *, commit=True):
                    assert UUID(payload["dataset_id"]) == dataset.id
                    return original_snapshot(db, uid, wid, {**payload, "supplemental_cases": extra}, commit=commit)
                release_engine.create_evaluation_snapshot = fixture_snapshot
                try:
                    check = create_release_check(
                        db, user_id, UUID(workflow_id), version_id=UUID(version_id),
                        expected_publication_generation=generation,
                        expected_policy_revision=policy.revision,
                        idempotency_key=f"publication-fixture-{version_id}-{generation}",
                    )
                finally:
                    release_engine.create_evaluation_snapshot = original_snapshot
                assert check.candidate_version_id == UUID(version_id)
                assert check.job_id is not None
                check_id, job_id, policy_revision = str(check.id), str(check.job_id), policy.revision
            _run_async(job_queue.dispatch_job(UUID(job_id)))
        finally:
            settings.run_execution_mode = old_mode
            for (module, name), value in replacements.items():
                setattr(module, name, value)

    with factory(expire_on_commit=False) as db:
        check = db.get(ReleaseCheck, UUID(check_id))
        assert check.status == "passed", check.summary_json
        assert check.expires_at is not None
        assert check.job_id == UUID(job_id)
        assert check.candidate_version_id == UUID(version_id)
        for case in db.query(__import__("app.db.release_models", fromlist=["ExperimentCaseResult"]).ExperimentCaseResult).filter_by(experiment_id=check.experiment_id).all():
            assert case.run_id is not None
            assert case.outcome == "completed"
            assert case.evaluation_status == "scored"
        eligibility = check_eligibility(db, user_id, check)
        assert eligibility["publishable"], eligibility
        manifest_id = str(check.candidate_manifest_id)
        snapshot_id = str(check.evaluation_snapshot_id)
    if client is None:
        from app.api.platform import PublishPayload
        from app.services.audit import record_audit
        from app.services.deployments import sync_deployment
        from app.services.release_engine import publish_evaluated_release
        from app.services.schedule_sync import sync_workflow_schedule

        payload = PublishPayload(
            version_id=UUID(version_id), release_check_id=UUID(check_id),
            execution_manifest_id=UUID(manifest_id), evaluation_snapshot_id=UUID(snapshot_id),
            expected_publication_generation=generation, expected_policy_revision=policy_revision,
        )
        with factory(expire_on_commit=False) as db:
            def apply(session, workflow, version, _release):
                previous = workflow.published_version_id
                sync_deployment(session, workflow)
                sync_workflow_schedule(session, workflow_id=workflow.id, version_id=version.id, graph_json=version.graph_json or {})
                record_audit(session, user_id, "publish", "workflow", workflow.id,
                    {"version": version.version_number, "previous_version_id": str(previous) if previous else None, "release_check_id": check_id})
            return publish_evaluated_release(
                db, user_id, UUID(workflow_id), version_id=UUID(version_id),
                release_check_id=UUID(check_id), expected_publication_generation=generation,
                apply_publication=apply,
            )
    response = client.post(f"/api/workflows/{workflow_id}/publish", json={
        "version_id": version_id, "release_check_id": check_id,
        "execution_manifest_id": manifest_id, "evaluation_snapshot_id": snapshot_id,
        "expected_publication_generation": generation, "expected_policy_revision": policy_revision,
    })
    assert response.status_code == 200, response.text
    return response.json()
