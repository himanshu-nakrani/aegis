from datetime import datetime, timedelta, timezone
from uuid import uuid4

from fastapi.testclient import TestClient

from app.auth.deps import DEFAULT_DEV_USER_ID
from app.db import models
from app.db.database import SessionLocal
from app.main import app

client = TestClient(app)


def _seed_workflow_and_version(db, name: str) -> tuple[models.Workflow, models.WorkflowVersion]:
    workflow = models.Workflow(id=uuid4(), user_id=DEFAULT_DEV_USER_ID, name=name)
    version = models.WorkflowVersion(
        id=uuid4(),
        workflow_id=workflow.id,
        version_number=1,
        graph_json={"nodes": [], "edges": []},
    )
    db.add(workflow)
    db.add(version)
    db.commit()
    return workflow, version


def test_search_runs_applies_issues_and_active_filters_before_limit_and_reports_has_more():
    phrase = f"run-search-cap-{uuid4().hex[:8]}"
    base_time = datetime(2026, 1, 1, 0, 0, 0, tzinfo=timezone.utc)
    db = SessionLocal()
    workflow = None
    try:
        workflow, version = _seed_workflow_and_version(db, f"SearchCap {phrase}")

        older_runs = [
            ("failed", None, "older-failed"),
            ("cancelled", None, "older-cancelled"),
            ("completed", {"guardrail_blocked": True}, "older-blocked"),
            ("completed", {"eval_passed": False}, "older-eval-fail"),
            ("running", None, "older-running"),
            ("pending", None, "older-pending"),
            ("queued", None, "older-queued"),
            ("awaiting_approval", None, "older-awaiting"),
        ]
        ids_by_tag: dict[str, str] = {}
        for idx, (status, metrics, tag) in enumerate(older_runs):
            run = models.WorkflowRun(
                id=uuid4(),
                workflow_version_id=version.id,
                status=status,
                input_text=f"{phrase} {tag}",
                final_output="ok",
                metrics_json=metrics,
                created_at=base_time + timedelta(seconds=idx),
            )
            db.add(run)
            ids_by_tag[tag] = str(run.id)

        # Seed 55 newer healthy completed runs with the same phrase so the
        # older issue/active runs fall past the 50-hit cut on an unfiltered query.
        for idx in range(55):
            metrics = (
                {"guardrail_blocked": False, "eval_passed": True}
                if idx % 2 == 0
                else None
            )
            db.add(
                models.WorkflowRun(
                    id=uuid4(),
                    workflow_version_id=version.id,
                    status="completed",
                    input_text=f"{phrase} healthy-{idx}",
                    final_output="done",
                    metrics_json=metrics,
                    created_at=base_time + timedelta(seconds=100 + idx),
                )
            )
        db.commit()

        # Unfiltered search returns newest 50 and reports has_more=True.
        all_resp = client.get(f"/api/observability/runs?search={phrase}&limit=50")
        assert all_resp.status_code == 200
        all_body = all_resp.json()
        assert len(all_body["recent_runs"]) == 50
        assert all_body["has_more"] is True

        # Issues filter applies before the limit cut and finds all 4 issue kinds.
        issues_resp = client.get(
            f"/api/observability/runs?search={phrase}&filter=failed&limit=50"
        )
        assert issues_resp.status_code == 200
        issues_body = issues_resp.json()
        assert issues_body["has_more"] is False
        issue_ids = {row["run_id"] for row in issues_body["recent_runs"]}
        assert issue_ids == {
            ids_by_tag["older-failed"],
            ids_by_tag["older-cancelled"],
            ids_by_tag["older-blocked"],
            ids_by_tag["older-eval-fail"],
        }

        # Active filter applies before the limit cut and finds all 4 active statuses.
        active_resp = client.get(
            f"/api/observability/runs?search={phrase}&filter=running&limit=50"
        )
        assert active_resp.status_code == 200
        active_body = active_resp.json()
        assert active_body["has_more"] is False
        active_ids = {row["run_id"] for row in active_body["recent_runs"]}
        assert active_ids == {
            ids_by_tag["older-running"],
            ids_by_tag["older-pending"],
            ids_by_tag["older-queued"],
            ids_by_tag["older-awaiting"],
        }

        # Exact boundary: limit == matching count -> has_more=False; limit < count -> has_more=True.
        exact_resp = client.get(
            f"/api/observability/runs?search={phrase}&filter=failed&limit=4"
        )
        assert exact_resp.status_code == 200
        assert len(exact_resp.json()["recent_runs"]) == 4
        assert exact_resp.json()["has_more"] is False

        truncated_resp = client.get(
            f"/api/observability/runs?search={phrase}&filter=failed&limit=3"
        )
        assert truncated_resp.status_code == 200
        assert len(truncated_resp.json()["recent_runs"]) == 3
        assert truncated_resp.json()["has_more"] is True

        # Invalid filter is rejected.
        bad_resp = client.get(f"/api/observability/runs?search={phrase}&filter=bogus")
        assert bad_resp.status_code == 422
    finally:
        if workflow is not None:
            db.delete(workflow)
            db.commit()
        db.close()
