"""Repair validates evidence and adopts a draft without publishing."""

import json
from unittest.mock import MagicMock, patch
from uuid import UUID

import pytest

from fastapi.testclient import TestClient

from app.db import models
from app.db.database import SessionLocal
from app.main import app
from app.services import repair_jobs, run_repair
from app.services.draft_graph import graph_hash
from app.services.run_repair import adopt, validate_repair
from tests.conftest import valid_graph

client = TestClient(app)


def _graph(label: str) -> dict:
    return valid_graph(
        [
            {
                "id": "n1",
                "position": {"x": 0, "y": 0},
                "data": {"label": label, "nodeType": "tool", "toolType": "calculator"},
            }
        ]
    )


def _failed_run() -> tuple[str, str]:
    created = client.post("/api/workflows", json={"name": "Repair", "graph_json": _graph("Live")})
    assert created.status_code == 200, created.text
    workflow_id = created.json()["id"]
    version_id = created.json()["draft_version"]["id"]
    db = SessionLocal()
    run = models.WorkflowRun(
        workflow_version_id=UUID(version_id),
        status="failed",
        input_text="2+2",
        final_output="5",
    )
    db.add(run)
    db.commit()
    run_id = str(run.id)
    db.close()
    return workflow_id, run_id


def _candidate(workflow_id: str, run_id: str) -> str:
    repair = client.post("/api/run-repairs", json={"source_run_id": run_id})
    assert repair.status_code == 201, repair.text
    repair_id = repair.json()["id"]
    assert client.post(
        f"/api/run-repairs/{repair_id}/context",
        json={"consent": ["output"]},
    ).status_code == 422
    assert client.post(
        f"/api/run-repairs/{repair_id}/context",
        json={"consent": ["input", "output"]},
    ).status_code == 200
    assert client.post(
        f"/api/run-repairs/{repair_id}/proposals",
        json={"graph_json": _graph("Fixed"), "origin": "manual"},
    ).status_code == 200
    candidate = client.post(f"/api/run-repairs/{repair_id}/candidate")
    assert candidate.status_code == 200, candidate.text
    assert candidate.json()["candidate_version_id"]
    current = client.get(f"/api/workflows/{workflow_id}")
    assert current.json()["latest_version"]["graph_json"]["nodes"]
    labels = [
        node["data"].get("label")
        for node in current.json()["latest_version"]["graph_json"]["nodes"]
    ]
    assert "Fixed" not in labels
    return repair_id


def _dataset(workflow_id: str, text: str = "3+3", expected: str = "6.0") -> dict:
    dataset = client.post("/api/datasets", json={"workflow_id": workflow_id, "name": "Regression"}).json()
    assert client.post(f"/api/datasets/{dataset['id']}/items", json={
        "input_text": text, "expected_output": expected,
    }).status_code == 201
    return {"dataset_id": dataset["id"], "dataset_revision": 1}


def test_validation_blocks_workflow_knowledge_until_it_can_pin_the_revision(monkeypatch):
    token = "stored reference token"
    graph = valid_graph(
        [
            {
                "id": "kb",
                "position": {"x": 0, "y": 0},
                "data": {
                    "label": "KB",
                    "nodeType": "kb_retrieve",
                    "kbSource": "workflow",
                    "kbMethod": "bm25",
                    "kbQuery": "{{input.text}}",
                },
            }
        ]
    )
    created = client.post("/api/workflows", json={"name": "KB repair", "graph_json": graph})
    assert created.status_code == 200, created.text
    workflow_id = created.json()["id"]
    version_id = created.json()["draft_version"]["id"]
    added = client.post(
        f"/api/workflows/{workflow_id}/knowledge",
        json={"title": "Reference", "text": token},
    )
    assert added.status_code == 200, added.text
    db = SessionLocal()
    run = models.WorkflowRun(
        workflow_version_id=UUID(version_id),
        status="failed",
        input_text=token,
        final_output="missing",
    )
    db.add(run)
    db.commit()
    run_id = str(run.id)
    db.close()
    repair = client.post("/api/run-repairs", json={"source_run_id": run_id})
    assert repair.status_code == 201, repair.text
    repair_id = repair.json()["id"]
    assert client.post(
        f"/api/run-repairs/{repair_id}/context",
        json={"consent": ["input", "output"]},
    ).status_code == 200
    assert client.post(
        f"/api/run-repairs/{repair_id}/proposals",
        json={"graph_json": graph, "origin": "manual"},
    ).status_code == 200
    assert client.post(f"/api/run-repairs/{repair_id}/candidate").status_code == 200
    monkeypatch.setattr("app.api.run_repairs.execute_graph_text", lambda *_: pytest.fail("unsafe graph executed"))
    validation = client.post(
        f"/api/run-repairs/{repair_id}/validations",
        json={"expected_output": token},
    )
    assert validation.status_code == 200, validation.text
    summary = validation.json()["validation"]["summary"]
    assert summary["reason"] == "unsafe_graph"
    assert summary["blocked_nodes"] == {"base": ["kb"], "candidate": ["kb"]}
    assert validation.json()["validation"]["status"] == "incomplete"


def test_api_validation_already_satisfied_and_unvalidated_adopt_does_not_publish():
    workflow_id, run_id = _failed_run()
    repair_id = _candidate(workflow_id, run_id)
    validation = client.post(
        f"/api/run-repairs/{repair_id}/validations",
        json={"expected_output": "4.0"},
    )
    assert validation.status_code == 200, validation.text
    body = validation.json()["validation"]
    summary = body["summary"]
    assert body["publishable"] is False
    assert summary.get("reason") != "execution_deferred"
    assert summary.get("base_output")
    assert summary["base_output"] == summary["candidate_output"]
    assert summary["base_output"] != "5"
    assert body["status"] == "already_satisfied"
    assert summary["base_score"] == summary["candidate_score"] == 5.0
    assert summary["delta"] == 0.0
    blocked = client.post(
        f"/api/run-repairs/{repair_id}/adopt",
        json={"expected_draft_revision": 1, "adoption_mode": "validated"},
    )
    assert blocked.status_code == 409
    current = client.get(f"/api/workflows/{workflow_id}")
    adopted = client.post(
        f"/api/run-repairs/{repair_id}/adopt",
        json={
            "expected_draft_revision": current.json()["draft_revision"],
            "adoption_mode": "unvalidated",
        },
    )
    assert adopted.status_code == 200, adopted.text
    assert adopted.json()["state"] == "adopted"
    assert adopted.json()["publishable"] is False
    db = SessionLocal()
    workflow = db.get(models.Workflow, UUID(workflow_id))
    assert workflow.published_version_id is None
    assert str(workflow.draft_version_id) == adopted.json()["candidate_version_id"]
    db.close()


def test_injected_runner_can_pass_and_validated_adopt_stays_unpublished():
    workflow_id, run_id = _failed_run()
    repair_id = _candidate(workflow_id, run_id)
    dataset = _dataset(workflow_id)
    db = SessionLocal()
    repair = db.get(models.RunRepair, UUID(repair_id))

    def runner(version, text):
        if text == "3+3":
            return "6.0"
        assert text == "2+2"
        return "4" if version.id == repair.candidate_version_id else "incorrect"

    validation = validate_repair(
        db, repair, expected_output="4", runner=runner,
        dataset_id=UUID(dataset["dataset_id"]), dataset_revision=dataset["dataset_revision"],
    )
    assert validation.status == "passed"
    assert validation.summary_json["base_score"] == 1.0
    assert validation.summary_json["candidate_score"] == 5.0
    assert validation.summary_json["delta"] == 4.0
    assert validation.summary_json["publishable"] is False
    db.commit()
    db.close()
    current = client.get(f"/api/workflows/{workflow_id}")
    adopted = client.post(
        f"/api/run-repairs/{repair_id}/adopt",
        json={
            "expected_draft_revision": current.json()["draft_revision"],
            "adoption_mode": "validated",
        },
    )
    assert adopted.status_code == 200, adopted.text
    db = SessionLocal()
    workflow = db.get(models.Workflow, UUID(workflow_id))
    assert workflow.published_version_id is None
    db.close()


def test_durable_validation_replays_frozen_dataset_and_reports_regression(monkeypatch):
    workflow_id, run_id = _failed_run()
    repair_id = _candidate(workflow_id, run_id)
    dataset = _dataset(workflow_id)
    monkeypatch.setattr(repair_jobs, "_next_id", lambda: None)
    monkeypatch.setattr("app.api.run_repairs.settings.run_execution_mode", "worker")
    payload = {"expected_output": "", **dataset}
    original = client.post(f"/api/run-repairs/{repair_id}/validations", json=payload)
    assert original.status_code == 200, original.text
    validation = original.json()["validation"]
    assert validation["status"] == "queued"
    assert client.post(f"/api/datasets/{dataset['dataset_id']}/items", json={
        "input_text": "not frozen", "expected_output": "not frozen",
    }).status_code == 201
    candidate_id = UUID(original.json()["candidate_version_id"])
    calls = []

    def runner(version, text):
        candidate = version.id == candidate_id
        calls.append((candidate, text))
        if text == "2+2":
            return "" if candidate else "mismatch"
        assert text == "3+3"
        return "mismatch" if candidate else "6.0"

    repair_jobs.dispatch(UUID(validation["id"]), runner=runner)
    repair_jobs.dispatch(UUID(validation["id"]), runner=lambda *_: pytest.fail("completed job dispatched again"))
    assert calls == [(False, "2+2"), (True, "2+2"), (True, "3+3"), (False, "3+3")]
    result = client.get(f"/api/run-repairs/{repair_id}").json()["validations"][0]
    assert result["status"] == "regressed"
    assert result["summary"]["regressed_cases"] == [2]
    assert result["summary"]["delta"] == 4.0
    conflict = client.post(f"/api/run-repairs/{repair_id}/validations", json=payload)
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "dataset_changed"


@pytest.mark.parametrize("message, status", [("2+2", "already_satisfied"), ("wrong", "incomplete")])
def test_chat_fixture_matches_arguments_without_touching_credentials(monkeypatch, message, status):
    graph = _graph("Chat")
    node = next(node for node in graph["nodes"] if node["id"] == "n1")
    node["data"] = {"label": "Slack", "nodeType": "integration", "integrationType": "slack"}
    created = client.post("/api/workflows", json={"name": "Fixture repair", "graph_json": graph})
    assert created.status_code == 200, created.text
    workflow_id = created.json()["id"]
    with SessionLocal() as db:
        run = models.WorkflowRun(
            workflow_version_id=UUID(created.json()["draft_version"]["id"]), status="failed", input_text="2+2",
        )
        db.add(run)
        db.commit()
        run_id = str(run.id)
    repair_id = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()["id"]
    assert client.post(f"/api/run-repairs/{repair_id}/context", json={"consent": ["input", "output"]}).status_code == 200
    assert client.post(f"/api/run-repairs/{repair_id}/proposals", json={"graph_json": graph}).status_code == 200
    assert client.post(f"/api/run-repairs/{repair_id}/candidate").status_code == 200
    fixture = client.post(f"/api/workflows/{workflow_id}/evaluation-fixture-sets", json={"records": [{
        "input_hash": graph_hash({"input": "2+2"}), "case_ordinal": 1, "ordinal": 1,
        "node_id": "n1", "tool": "slack", "schema_version": "chat_message_v1",
        "message": message, "response_status": 200,
    }]})
    assert fixture.status_code == 201, fixture.text
    monkeypatch.setattr("app.services.node_handlers._load_credential", lambda *_: pytest.fail("live credential accessed"))
    response = client.post(f"/api/run-repairs/{repair_id}/validations", json={
        "expected_output": "Slack 200", "fixture_set_id": fixture.json()["id"],
    })
    assert response.status_code == 200, response.text
    val = response.json()["validation"]
    assert val["status"] == status, val
    if status == "incomplete":
        assert val["summary"]["reason"] == "fixture_mismatch"


@pytest.mark.parametrize("node_data", [
    {"nodeType": "integration", "integrationType": "email"},
    {"nodeType": "tool", "toolType": "http", "httpMethod": "GET"},
    {"nodeType": "agent", "tools": [{"kind": "mcp"}]},
    {"nodeType": "memory_store"},
    {"nodeType": "sub_workflow"},
    {"nodeType": "human_approval"},
    {"nodeType": "code"},
])
def test_read_only_policy_rejects_unclassified_execution(node_data):
    graph = _graph("Unsafe")
    node = next(node for node in graph["nodes"] if node["id"] == "n1")
    node["data"] = node_data
    assert run_repair._blocked_nodes(graph) == ["n1"]


def test_missing_expectation_is_incomplete_before_dispatch(monkeypatch):
    workflow_id, run_id = _failed_run()
    repair_id = _candidate(workflow_id, run_id)
    monkeypatch.setattr("app.api.run_repairs.execute_graph_text", lambda *_: pytest.fail("unapproved case executed"))
    response = client.post(f"/api/run-repairs/{repair_id}/validations", json={})
    assert response.status_code == 200, response.text
    assert response.json()["validation"]["status"] == "incomplete"
    assert response.json()["validation"]["summary"]["reason"] == "expected_output_missing"


@pytest.mark.parametrize("save_before", ["candidate", "validation"])
def test_stale_base_blocks_new_artifacts(save_before):
    workflow_id, run_id = _failed_run()
    repair_id = (
        _candidate(workflow_id, run_id) if save_before == "validation"
        else client.post("/api/run-repairs", json={"source_run_id": run_id}).json()["id"]
    )
    if save_before == "candidate":
        assert client.post(f"/api/run-repairs/{repair_id}/proposals", json={"graph_json": _graph("Fixed")}).status_code == 200
    assert client.post(f"/api/workflows/{workflow_id}/versions", json={
        "graph_json": _graph("Other editor"), "expected_draft_revision": 1,
    }).status_code == 200
    url = "candidate" if save_before == "candidate" else "validations"
    rejected = client.post(
        f"/api/run-repairs/{repair_id}/{url}",
        json={"expected_output": "4.0"} if save_before == "validation" else None,
    )
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "base_changed"
    with SessionLocal() as db:
        assert db.query(models.BackgroundJob).count() == 0
        assert db.query(models.RunRepairValidation).count() == 0
        assert db.query(models.WorkflowVersion).filter_by(version_kind="repair_candidate").count() == (
            1 if save_before == "validation" else 0
        )


@patch("google.genai.Client")
def test_diagnosis_sends_only_approved_context_and_rejects_unverified_citations(genai):
    graph = valid_graph([{
        "id": "normalize", "position": {"x": 0, "y": 0},
        "data": {"label": "Normalize", "nodeType": "transform", "template": "urgent"},
    }])
    workflow = client.post("/api/workflows", json={"name": "Repair diagnosis", "graph_json": graph}).json()
    with SessionLocal() as db:
        run = models.WorkflowRun(
            workflow_version_id=UUID(workflow["draft_version"]["id"]), status="failed",
            input_text="unselected input", final_output="output token=from-private-run",
        )
        db.add(run)
        db.commit()
        run_id = str(run.id)
    root = "/api/run-repairs/" + client.post("/api/run-repairs", json={"source_run_id": run_id}).json()["id"]
    context = client.get(f"{root}/context?selections=output").json()
    assert "[REDACTED]" in context["evidence"][-1]["text"]
    assert "from-private-run" not in json.dumps(context)
    assert not genai.called
    request = {"consent": context["selections"], "bundle_hash": context["bundle_hash"]}
    assert client.post(f"{root}/diagnosis", json={**request, "consent": ["input"]}).status_code == 409
    assert not genai.called
    response = MagicMock()
    response.text = json.dumps({
        "hypothesis": "The template may be too broad.", "evidence_ids": ["invented-event"],
        "node_id": "normalize", "field": "template", "value": "standard",
    })
    genai.return_value.models.generate_content.return_value = response
    assert client.post(f"{root}/diagnosis", json=request).status_code == 422
    prompt = genai.return_value.models.generate_content.call_args.kwargs["contents"]
    assert "unselected input" not in prompt and "from-private-run" not in prompt
    assert client.get(root).json()["proposal"] is None
    response.text = response.text.replace("invented-event", "run.output")
    proposed = client.post(f"{root}/diagnosis", json=request)
    assert proposed.status_code == 200, proposed.text
    assert proposed.json()["changes"] == [
        {"node_id": "normalize", "field": "template", "before": "urgent", "after": "standard"},
    ]
    assert client.get(root).json()["candidate_version_id"] is None


def test_manual_repair_rejects_hidden_runtime_changes_and_adopt_never_syncs_schedules(monkeypatch):
    workflow_id, run_id = _failed_run()
    repair_id = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()["id"]
    graph = _graph("Fixed")
    next(node for node in graph["nodes"] if node["id"] == "n1")["data"]["apiBase"] = "https://example.invalid"
    forbidden = client.post(f"/api/run-repairs/{repair_id}/proposals", json={"graph_json": graph})
    assert forbidden.status_code == 422
    assert forbidden.json()["detail"]["code"] == "unsupported_patch"
    assert client.post(f"/api/run-repairs/{repair_id}/proposals", json={"graph_json": _graph("Fixed")}).status_code == 200
    assert client.post(f"/api/run-repairs/{repair_id}/candidate").status_code == 200
    monkeypatch.setattr("app.services.draft_graph.sync_workflow_schedule", lambda *_, **__: pytest.fail("schedule synced"))
    adopted = client.post(f"/api/run-repairs/{repair_id}/adopt", json={
        "expected_draft_revision": 1, "adoption_mode": "unvalidated",
    })
    assert adopted.status_code == 200, adopted.text
    assert adopted.json()["state"] == "adopted"
    with SessionLocal() as db:
        assert db.get(models.Workflow, UUID(workflow_id)).published_version_id is None


def test_stale_session_cannot_adopt_over_another_adoption():
    workflow_id, run_id = _failed_run()
    version_id = client.get(f"/api/workflows/{workflow_id}").json()["draft_version"]["id"]
    db = SessionLocal()
    other = models.WorkflowRun(
        workflow_version_id=UUID(version_id),
        status="failed",
        input_text="2+2",
        final_output="5",
    )
    db.add(other)
    db.commit()
    other_id = str(other.id)
    db.close()
    repair_a = _candidate(workflow_id, run_id)
    repair_b = _candidate(workflow_id, other_id)
    first_db = SessionLocal()
    second_db = SessionLocal()
    try:
        first = first_db.get(models.RunRepair, UUID(repair_a))
        second = second_db.get(models.RunRepair, UUID(repair_b))
        assert first_db.get(models.Workflow, UUID(workflow_id)).draft_revision == 1
        assert second_db.get(models.Workflow, UUID(workflow_id)).draft_revision == 1
        adopt(first_db, first, expected_revision=1, mode="unvalidated")
        first_db.commit()
        with pytest.raises(Exception) as blocked:
            adopt(second_db, second, expected_revision=1, mode="unvalidated")
        assert getattr(blocked.value, "status_code", None) == 409
        second_db.rollback()
    finally:
        first_db.close()
        second_db.close()
    check = SessionLocal()
    workflow = check.get(models.Workflow, UUID(workflow_id))
    states = [
        row.state
        for row in check.query(models.RunRepair)
        .filter(models.RunRepair.workflow_id == workflow.id)
        .all()
    ]
    assert workflow.draft_revision == 2
    assert states.count("adopted") == 1
    check.close()
