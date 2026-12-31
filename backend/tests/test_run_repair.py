"""Fail-closed local repair and durable remote repair behavior tests."""

from __future__ import annotations

import copy
import json
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session, sessionmaker

from app.auth.deps import DEFAULT_DEV_USER_ID, get_current_user_id
from app.config import settings
from app.db import models
from app.db.database import Base, SessionLocal
from app.db.repair_models import RunRepairOperation, RunRepairProposal
from app.main import app
from app.schemas import repair as schema
from app.services import repair_jobs, run_repair
from app.services import run_repair as service
from app.services.draft_graph import graph_hash
from app.services.graph_defaults import wrap_graph_with_trigger_end
from app.services.knowledge_revisions import activate_candidates, deny_document, stage_version
from app.services.run_repair import adopt, validate_repair
from tests.conftest import valid_graph

client = TestClient(app)


@pytest.fixture()
def db():
    engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def foreign_keys(connection, _record):
        connection.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


def agent_node(instruction="Classify carefully"):
    return {
        "id": "classify", "type": "agentNode", "position": {"x": 300, "y": 100},
        "data": {"label": "Classify", "nodeType": "agent", "instruction": instruction},
    }


def setup_source(db, status="failed"):
    workflow = models.Workflow(id=uuid4(), user_id=DEFAULT_DEV_USER_ID, name="Repair target")
    graph = wrap_graph_with_trigger_end([agent_node()], [], entry_id="classify", exit_id="classify")
    version = models.WorkflowVersion(
        id=uuid4(), workflow_id=workflow.id, version_number=1, graph_json=graph,
        graph_hash=service.content_hash(graph), version_kind="authoring",
    )
    run = models.WorkflowRun(
        id=uuid4(), workflow_version_id=version.id, status=status,
        input_text="Private account 12345", final_output="wrong-category",
        completed_at=datetime.now(timezone.utc),
    )
    result = models.NodeResult(
        id=uuid4(), run_id=run.id, node_id="classify", node_type="agent", node_label="Classify",
        status="failed", output="credential=do-not-send", latency_ms=20,
    )
    db.add_all([workflow, version, run, result])
    workflow.draft_version_id = version.id
    workflow.draft_revision = 0
    db.commit()
    return workflow, version, run

def open_session(db, status="failed", key="open-1"):
    workflow, version, run = setup_source(db, status)
    repair = service.open_repair(
        db, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.OpenRepairRequest(
            source_run_id=run.id, base_version_id=version.id, expected_draft_revision=0,
        ), key=key,
    )
    return repair, version, run


def manual_input(repair, graph):
    return schema.ManualProposalRequest(
        base_version_id=repair.base_version_id,
        base_graph_hash=repair.base_graph_hash,
        proposed_graph=graph,
        note="Constrain the classifier",
    )


def test_open_and_preview_have_no_provider_calls(db, monkeypatch):
    def forbidden(*_args, **_kwargs):
        raise AssertionError("Open/preview must not call Assist")

    monkeypatch.setattr(service.assist_service, "explain_run", forbidden)
    monkeypatch.setattr(service.assist_service, "edit_graph", forbidden)
    repair, _version, _run = open_session(db)
    assert repair.state == "context_required"
    assert repair.base_draft_revision == 0

    context = service.create_context(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.CreateContextRequest(
            include=schema.ContextInclude(
                input=True, final_output=False, failed_node_error=True, node_ids=["classify"],
            ),
            redactions=[schema.Redaction(evidence_id="run.input", start=16, end=21)],
            provider="google", model="gemini-2.5-flash",
        ), key="context-1",
    )
    assert context.redacted_bundle_json["selected_context"]["run.input"] == "Private account [redacted:user]"
    assert "run.final_output" not in context.redacted_bundle_json["selected_context"]
    assert context.redacted_bundle_json["selected_context"]["node.classify.output"] == "[redacted:secret-field]"
    # Previewing records the exact bundle but is fail-closed: it does not
    # authorize sending that bundle to a provider.
    assert context.consent_json["send_selected_context"] is False
    assert context.consent_json["bundle_hash"] == context.context_hash
    assert context.consent_json["categories"] == sorted(
        context.redacted_bundle_json["selected_context"]
    )
    assert repair.state == "context_ready"

    db.expire_all()
    persisted = db.get(service.RunRepairContext, context.id)
    persisted.content_expires_at = persisted.content_expires_at.replace(tzinfo=None)
    assert service.serialize_context(persisted)["preview"]["run.input"] == "Private account [redacted:user]"
    persisted.content_expires_at = service.utcnow()
    assert service.serialize_context(persisted)["preview"] == {}

def test_running_source_cannot_open(db):
    _workflow, version, run = setup_source(db)
    run.status = "running"
    db.commit()
    with pytest.raises(service.RepairError) as error:
        service.open_repair(db, user_id=DEFAULT_DEV_USER_ID, payload=schema.OpenRepairRequest(
            source_run_id=run.id, base_version_id=version.id, expected_draft_revision=0,
        ), key="running-open")
    assert error.value.code == "run_not_terminal"


def test_manual_proposal_needs_no_assist_and_rejects_hidden_config(db, monkeypatch):
    repair, version, _run = open_session(db)
    monkeypatch.setattr(service.assist_service, "edit_graph", lambda *_: (_ for _ in ()).throw(AssertionError("No Assist on manual path")))
    graph = copy.deepcopy(version.graph_json)
    next(node for node in graph["nodes"] if node["id"] == "classify")["data"]["instruction"] = "Return only billing or technical."
    proposal = service.create_proposal(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=manual_input(repair, graph), key="manual-1",
    )
    assert proposal.origin == "manual"
    operation = next(row for row in proposal.diff_json["operations"] if row["op"] == "set_node_field")
    assert operation["node_id"] == "classify"
    assert operation["field"] == "instruction"

    unsafe = copy.deepcopy(graph)
    next(node for node in unsafe["nodes"] if node["id"] == "classify")["data"]["apiBase"] = "https://attacker.invalid"
    with pytest.raises(service.RepairError) as error:
        service.create_proposal(db, repair=repair, user_id=DEFAULT_DEV_USER_ID, payload=manual_input(repair, unsafe), key="manual-2")
    assert error.value.code == "unsupported_patch"
    assert db.query(RunRepairProposal).filter(RunRepairProposal.repair_id == repair.id).count() == 1


def test_tool_mutation_and_approval_bypass_rejected(db):
    repair, version, _run = open_session(db)
    graph = copy.deepcopy(version.graph_json)
    next(node for node in graph["nodes"] if node["id"] == "classify")["data"]["tools"] = [{"kind": "node", "nodeId": "new-tool"}]
    with pytest.raises(service.RepairError) as error:
        service.create_proposal(db, repair=repair, user_id=DEFAULT_DEV_USER_ID, payload=manual_input(repair, graph), key="unsafe-tools")
    assert error.value.code in {"unsupported_patch", "invalid_graph"}

    # Even a valid DAG cannot remove a surviving path's mandatory human gate.
    base = wrap_graph_with_trigger_end([
        {"id": "approve", "position": {"x": 200, "y": 0}, "data": {"nodeType": "human_approval", "label": "Approve", "approvalAssignee": "owner"}},
        agent_node(),
    ], [
        {"id": "a-to-c", "source": "approve", "target": "classify"},
    ], entry_id="approve", exit_id="classify")
    version.graph_json = base
    db.commit()
    db.refresh(repair)
    repair.base_graph_hash = service.content_hash(base)
    db.commit()
    bypass = copy.deepcopy(base)
    bypass["edges"].append({"id": "bypass", "source": "trigger", "target": "end"})
    with pytest.raises(service.RepairError) as error:
        service.validate_proposal(db, user_id=DEFAULT_DEV_USER_ID, base_graph=base, proposed_graph=bypass)
    assert error.value.code == "unsupported_patch"


def test_candidate_is_append_only_and_adoption_cas(db, monkeypatch):
    repair, version, _run = open_session(db)
    graph = copy.deepcopy(version.graph_json)
    next(node for node in graph["nodes"] if node["id"] == "classify")["data"]["instruction"] = "Return one supported label."
    proposal = service.create_proposal(db, repair=repair, user_id=DEFAULT_DEV_USER_ID, payload=manual_input(repair, graph), key="proposal")
    base_manifest_id = uuid4()
    candidate_manifest_id = uuid4()
    monkeypatch.setattr(service, "integrate_manifests", lambda *_args, **_kwargs: {
        "base_manifest_id": str(base_manifest_id),
        "candidate_manifest_id": str(candidate_manifest_id),
    })
    original_base_graph = copy.deepcopy(version.graph_json)
    candidate, manifests, _response = service.create_candidate(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.CreateCandidateRequest(
            proposal_id=proposal.id, reviewed_graph_hash=proposal.proposed_graph_hash,
            expected_base_version_id=version.id, expected_draft_revision=0,
            confirm_unpublished_candidate=True,
        ), key="candidate",
    )
    assert candidate.id != version.id
    assert candidate.version_number == 2
    assert version.graph_json == original_base_graph
    assert manifests["candidate_manifest_id"] == str(candidate_manifest_id)
    assert repair.state == "candidate_ready"

    receipt = db.query(RunRepairOperation).filter_by(operation="candidate", idempotency_key="candidate").one()
    replay = service.idempotency_replay(
        db, user_id=DEFAULT_DEV_USER_ID, operation="candidate", key="candidate",
        payload=schema.CreateCandidateRequest(
            proposal_id=proposal.id, reviewed_graph_hash=proposal.proposed_graph_hash,
            expected_base_version_id=version.id, expected_draft_revision=0,
            confirm_unpublished_candidate=True,
        ).model_dump(mode="json"),
    )
    assert replay.result_resource_ids_json["response"]["candidate_version_id"] == str(candidate.id)
    with pytest.raises(service.RepairError) as mismatch:
        service.idempotency_replay(db, user_id=DEFAULT_DEV_USER_ID, operation="candidate", key="candidate", payload={})
    assert mismatch.value.code == "idempotency_payload_mismatch"

    # Simulate a normal save after candidate materialization: candidate materialization
    # never advances the old base, but adoption cannot consume a changed latest graph.
    version.graph_json = original_base_graph
    db.commit()
    adopted = service.adopt_candidate(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.AdoptRepairRequest(
            candidate_version_id=candidate.id,
            expected_draft_revision=0, mode="unvalidated", acknowledge_no_publish=True,
            acknowledge_reasons_hash=service.content_hash(service.adoption_reasons({})),
        ), key="adopt",
    )
    assert adopted["draft_version_id"] == str(candidate.id)
    assert adopted["published_and_schedules_unchanged"] is True
    assert repair.state == "adopted"

    with pytest.raises(service.RepairError) as consumed:
        service.adopt_candidate(
            db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
            payload=schema.AdoptRepairRequest(
                candidate_version_id=candidate.id, expected_draft_revision=0,
                mode="unvalidated", acknowledge_no_publish=True,
                acknowledge_reasons_hash=service.content_hash(service.adoption_reasons({})),
            ), key="adopt-fresh-key",
        )
    assert consumed.value.code == "base_changed"


def test_candidate_base_conflict_rolls_back_version(db, monkeypatch):
    repair, version, _run = open_session(db)
    graph = copy.deepcopy(version.graph_json)
    next(node for node in graph["nodes"] if node["id"] == "classify")["data"]["instruction"] = "Changed"
    proposal = service.create_proposal(db, repair=repair, user_id=DEFAULT_DEV_USER_ID, payload=manual_input(repair, graph), key="proposal")
    version.graph_json = copy.deepcopy(graph)
    db.commit()
    monkeypatch.setattr(service, "integrate_manifests", lambda **_kwargs: (_ for _ in ()).throw(AssertionError("Must not resolve manifests for stale base")))
    with pytest.raises(service.RepairError) as error:
        service.create_candidate(db, repair=repair, user_id=DEFAULT_DEV_USER_ID, payload=schema.CreateCandidateRequest(
            proposal_id=proposal.id, reviewed_graph_hash=proposal.proposed_graph_hash,
            expected_base_version_id=version.id, expected_draft_revision=0,
            confirm_unpublished_candidate=True,
        ), key="stale-candidate")
    assert error.value.code == "base_changed"
    assert db.query(models.WorkflowVersion).count() == 1


def consented_diagnosis_job(db, *, key="context", job="diagnosis"):
    repair, _version, _run = open_session(db)
    context = service.create_context(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.CreateContextRequest(
            include=schema.ContextInclude(input=True),
            redactions=[schema.Redaction(evidence_id="run.input", start=16, end=21)],
            provider="google", model="gemini-2.5-flash",
        ), key=key,
    )
    job = service.queue_diagnosis(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.DiagnoseRequest(
            context_id=context.id, context_hash=context.context_hash,
            instruction="Suggest the smallest supported change.",
            consent=schema.DiagnosisConsent(send_selected_context=True),
        ), key=job,
    )
    return repair, job


@pytest.mark.asyncio
@pytest.mark.parametrize("job_status", ["failed", "cancelled", "completed"])
async def test_cancelling_terminal_diagnosis_unlocks_manual_repair(db, job_status):
    repair, job = consented_diagnosis_job(db)
    service._advance_repair(db, repair, state="diagnosing")
    job.status = job_status
    db.commit()

    await service.cancel_repair(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.CancelRepairRequest(operation="diagnosis"), key=f"cancel-{job_status}",
    )
    db.refresh(repair)
    assert repair.state == ("diagnosis_failed" if job_status == "failed" else "cancelled")
    assert service.serialize_repair(db, repair)["capabilities"]["manual_proposal"] is True


@pytest.mark.asyncio
async def test_cancelling_queued_diagnosis_is_terminal(db, monkeypatch):
    repair, job = consented_diagnosis_job(db)
    monkeypatch.setattr(
        service.assist_service, "explain_run",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Cancelled queue must not call provider")),
    )

    await service.cancel_repair(
        db, repair=repair, user_id=DEFAULT_DEV_USER_ID,
        payload=schema.CancelRepairRequest(operation="diagnosis"), key="queued-cancel",
    )
    db.refresh(job)
    assert job.status == "cancelled"
    assert repair.state == "cancelled"
    assert service.serialize_repair(db, repair)["capabilities"]["manual_proposal"] is True


@pytest.mark.asyncio
async def test_diagnosis_failure_is_sanitized_and_unlocks_manual_repair(db, monkeypatch):
    repair, job = consented_diagnosis_job(db)
    monkeypatch.setattr(service, "SessionLocal", lambda: db)
    monkeypatch.setattr(db, "close", lambda: None)
    monkeypatch.setattr(
        service.assist_service, "explain_run",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("provider-private-details")),
    )

    with pytest.raises(RuntimeError, match="Assist diagnosis or proposal validation failed."):
        await service.execute_diagnosis_job(job.id)
    db.refresh(job)
    db.refresh(repair)
    assert job.status == "failed"
    assert job.error == "Assist diagnosis or proposal validation failed."
    assert "provider-private-details" not in job.error
    assert "AttributeError" not in job.error
    assert repair.state == "diagnosis_failed"
    assert service.serialize_repair(db, repair)["capabilities"]["manual_proposal"] is True


def test_terminal_diagnosis_read_releases_stuck_cancelling_lock(db):
    repair, job = consented_diagnosis_job(db)
    service._advance_repair(db, repair, state="diagnosing")
    job.status = "failed"
    job.error = "Assist diagnosis or proposal validation failed."
    repair.cancel_requested_at = service.utcnow()
    repair.state = "cancelling"
    db.commit()

    service.reconcile_terminal_diagnosis(db, repair)
    db.refresh(repair)
    assert repair.state == "cancelled"
    assert service.serialize_repair(db, repair)["capabilities"]["manual_proposal"] is True


def test_prior_diagnosis_cancel_does_not_erase_validation_results(db):
    repair, _job = consented_diagnosis_job(db)
    repair.cancel_requested_at = service.utcnow()
    repair.state = "validation_queued"
    db.commit()

    service.synchronize_validation_state(db, repair, {"status": "inconclusive", "classification": "incomplete"})
    db.refresh(repair)
    assert repair.state == "results_ready"
    assert repair.cancel_requested_at is None

    repair.cancel_requested_at = service.utcnow()
    repair.state = "cancelling"
    service.synchronize_validation_state(db, repair, {"status": "inconclusive"})
    db.refresh(repair)
    assert repair.state == "cancelled"
    assert repair.cancel_requested_at is not None


# Remote durable repair coverage.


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


def _failed_run(graph=None, *, input_text="2+2") -> tuple[str, str]:
    created = client.post("/api/workflows", json={"name": "Repair", "graph_json": graph or _graph("Live")})
    assert created.status_code == 200, created.text
    workflow_id = created.json()["id"]
    version_id = created.json()["draft_version"]["id"]
    db = SessionLocal()
    run = models.WorkflowRun(
        workflow_version_id=UUID(version_id),
        status="failed",
        input_text=input_text,
        final_output="5",
    )
    db.add(run)
    db.commit()
    run_id = str(run.id)
    db.close()
    return workflow_id, run_id


def _candidate(workflow_id: str, run_id: str, graph=None) -> str:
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
        json={"graph_json": graph or _graph("Fixed"), "origin": "manual"},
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


def _node(node_id, kind, **data):
    return {"id": node_id, "position": {"x": 0, "y": 0}, "data": {"label": node_id, "nodeType": kind, **data}}


def _edge(edge_id, source, target, route=None):
    return {"id": edge_id, "source": source, "target": target, **({"data": {"route": route}} if route else {})}


def test_scenario_06_prompt_isolation_detaches_a_pinned_copy():
    prompt = client.post("/api/prompts", json={"name": "Shared repair prompt", "template": "Pinned copy"}).json()
    ref = {"prompt_id": prompt["id"], "version": 1}
    graph = valid_graph([_node("agent", "agent", instruction="Inline fallback", promptRef=ref)])
    workflow_id, run_id = _failed_run(graph)
    other_workflow_id, _ = _failed_run(graph)
    detached = deepcopy(graph)
    detached["nodes"][1]["data"].pop("promptRef")
    detached["nodes"][1]["data"]["instruction"] = "Edited copy"
    root = "/api/run-repairs/" + _candidate(workflow_id, run_id, detached)
    detail = client.get(root).json()
    assert detail["editable_fields"][0]["value"] == "Pinned copy"
    with SessionLocal() as db:
        candidate = db.get(models.WorkflowVersion, UUID(detail["candidate_version_id"]))
        assert candidate.graph_json["nodes"][1]["data"] == detached["nodes"][1]["data"]
        for wid in (workflow_id, other_workflow_id):
            workflow = db.get(models.Workflow, UUID(wid))
            assert db.get(models.WorkflowVersion, workflow.draft_version_id).graph_json == graph
        stored = db.get(models.Prompt, UUID(prompt["id"]))
        assert stored.current_version == 1 and stored.versions[0].template == "Pinned copy"
        db.delete(stored.versions[0])
        db.commit()
    result = client.post(f"{root}/validations", json={"expected_output": "Edited copy"})
    assert result.status_code == 404
    assert result.json()["detail"]["code"] == "prompt_version_not_found"


def test_scenario_07_supported_classifier_edges_and_mandatory_control():
    graph = valid_graph(
        [_node("route", "classifier", instruction="original", categories=["a", "b"]),
         _node("first", "transform", template="first"), _node("second", "transform", template="second"),
         _node("approval", "human_approval")],
        [_edge("a", "route", "first", "a"), _edge("b", "route", "second", "b"),
         _edge("first-approval", "first", "approval"), _edge("second-approval", "second", "approval")],
    )
    _, run_id = _failed_run(graph)
    repair = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()
    root = f"/api/run-repairs/{repair['id']}/proposals"
    changed = deepcopy(graph)
    changed["nodes"][1]["data"].update(instruction="updated", categories=["new-a", "b"])
    outgoing = [edge for edge in changed["edges"] if edge["source"] == "route"]
    outgoing[0].update(data={"route": "new-a"}, target="second")
    outgoing[1]["target"] = "first"
    result = client.post(root, json={"graph_json": changed})
    assert result.status_code == 200, result.text
    bypass = deepcopy(changed)
    bypass["edges"].append(_edge("bypass", "route", "end", "b"))
    result = client.post(root, json={"graph_json": bypass})
    assert result.status_code == 422, result.text
    assert result.json()["detail"]["code"] == "control_bypass"
    hidden = deepcopy(changed)
    hidden["nodes"][1]["data"]["apiBase"] = "https://example.invalid"
    assert client.post(root, json={"graph_json": hidden}).status_code == 422


def test_scenario_11_reference_free_rubric_does_not_freeze_observed_or_reference_answers():
    graph = valid_graph([_node("render", "transform", template="not JSON")])
    workflow_id, run_id = _failed_run(graph)
    edited = deepcopy(graph)
    edited["nodes"][1]["data"]["template"] = '{"ok":true}'
    root = "/api/run-repairs/" + _candidate(workflow_id, run_id, edited)
    result = client.post(f"{root}/validations", json={
        "evaluator": "valid_json", **_dataset(workflow_id, expected="unused reference"),
    }).json()["validation"]
    assert result["summary"]["reference_notice"] == "No reference answer; limited correctness evidence"
    assert result["summary"]["candidate_score"] == 5
    assert all(case["expected_output"] is None for case in result["summary"]["cases"])


def test_scenario_12_real_execution_recovery_has_no_focal_quality_delta():
    graph = valid_graph(
        [_node("render", "transform", template="{{input.text}}"), _node("calc", "tool", toolType="calculator")],
        [_edge("calc-input", "render", "calc")],
    )
    workflow_id, run_id = _failed_run(graph, input_text="invalid expression")
    edited = deepcopy(graph)
    edited["nodes"][1]["data"]["template"] = "2+2"
    root = "/api/run-repairs/" + _candidate(workflow_id, run_id, edited)
    regression = _dataset(workflow_id, text="2+2", expected="4.0")
    result = client.post(f"{root}/validations", json={"expected_output": "4.0", **regression}).json()["validation"]
    assert result["status"] == "passed", result
    assert result["summary"]["recovery_notice"] == "Execution restored; focal quality delta unavailable"
    assert result["summary"]["cases"][0]["base_content_status"] == "NOT_APPLICABLE"
    assert result["summary"]["base_score"] is result["summary"]["delta"] is None
    assert result["summary"]["comparable_cases"] == 1


def test_scenario_12_absolute_recovery_is_explicit_and_uncertainty_cannot_pass(queued_repair):
    root, payload = queued_repair

    def runner(version, text):
        if str(version.id) == client.get(root).json()["base_version_id"]:
            raise run_repair.WorkflowInputError()
        return "4.0" if text == "2+2" else "6.0"

    def attempt(options, run):
        validation = client.post(f"{root}/validations", json={**payload, **options}).json()["validation"]
        repair_jobs.dispatch(UUID(validation["id"]), runner=run)
        return next(row for row in client.get(root).json()["validations"] if row["id"] == validation["id"])

    assert attempt({}, runner)["status"] == "incomplete"
    absolute = attempt({"mode": "absolute_recovery"}, runner)
    assert absolute["status"] == "passed"
    assert absolute["summary"]["classification"] == "absolute_only_recovery"
    assert absolute["summary"]["comparable_cases"] == 0
    uncertain = attempt({"mode": "absolute_recovery"}, lambda *_: (_ for _ in ()).throw(TimeoutError()))
    assert uncertain["status"] == "incomplete"
    assert uncertain["summary"]["reason"] == "timeout"


def test_scenario_16_pinned_preview_can_be_diagnosed_but_not_used_as_evidence():
    workflow_id, run_id = _failed_run()
    with SessionLocal() as db:
        db.get(models.WorkflowRun, UUID(run_id)).authoring_overrides_json = {"pinned_outputs": {"n1": "5"}}
        db.commit()
    root = "/api/run-repairs/" + _candidate(workflow_id, run_id)
    assert client.get(f"{root}/context?selections=trace").status_code == 200
    result = client.post(f"{root}/validations", json={"expected_output": "4.0"})
    assert result.status_code == 422
    assert result.json()["detail"]["code"] == "authoring_preview_not_evidence"


def test_scenario_17_approved_session_history_is_frozen_and_memory_is_isolated(monkeypatch, queued_repair):
    root, payload = queued_repair
    run_id = UUID(client.get(root).json()["source_run_id"])
    with SessionLocal() as db:
        run = db.get(models.WorkflowRun, run_id)
        run.session_id = "live-session"
        run.metrics_json = {"session_history": [{"input": "previous request", "output": "previous answer"}]}
        db.commit()
    approved = client.get(f"{root}/validation-context").json()
    validation = client.post(f"{root}/validations", json={**payload, "history_hash": approved["history_hash"]})
    assert validation.status_code == 200, validation.text
    with SessionLocal() as db:
        db.get(models.WorkflowRun, run_id).metrics_json = {"session_history": [{"input": "changed", "output": "changed"}]}
        db.commit()
    seen = []

    def runner(_version, text, *, session_history=None):
        if text == "2+2":
            seen.append(deepcopy(session_history))
            session_history[0]["output"] = "arm-local mutation"
        return "4.0" if text == "2+2" else "6.0"

    repair_jobs.dispatch(UUID(validation.json()["validation"]["id"]), runner=runner)
    assert seen == [approved["history"], approved["history"]]
    result = client.post(f"{root}/validations", json={**payload, "history_hash": approved["history_hash"]})
    assert result.status_code == 409
    persistent = valid_graph([_node("mem", "memory_store", memoryPersistent=True)])
    assert run_repair._blocked_nodes(persistent) == ["mem"]


def test_scenario_17_real_workflow_memory_and_session_are_arm_local():
    workflow_id, _ = _failed_run()
    nodes = [
        _node("local", "memory_store", memoryPersistent=False, memoryValue="{{session.last_output}}"),
        _node("read", "memory_retrieve"),
    ]
    def execute(graph):
        version = models.WorkflowVersion(
            id=uuid4(), workflow_id=UUID(workflow_id), version_number=1,
            graph_json=graph, graph_hash=graph_hash(graph), version_kind="authoring",
        )
        return run_repair.execute_graph_text(version, "same key", session_history=[{"output": "frozen context"}])

    assert execute(valid_graph(nodes, [_edge("local-read", "local", "read")])) == "frozen context"
    assert execute(valid_graph(nodes[1:])) == ""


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


def test_scenario_14_not_reproduced_and_unvalidated_adopt_does_not_publish():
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
            "acknowledge_unvalidated": True,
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


def test_scenario_10_snapshot_stability_across_durable_replay(monkeypatch):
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


def test_scenario_13_measured_regression_blocks_validated_adoption(queued_repair):
    root, payload = queued_repair
    candidate = client.get(root).json()["candidate_version_id"]
    response = client.post(f"{root}/validations", json=payload)
    assert response.status_code == 200, response.text
    validation = response.json()["validation"]

    def run(version, text):
        return {
            ("2+2", False): "incorrect focal", ("2+2", True): "4.0",
            ("3+3", False): "6.0", ("3+3", True): "incorrect regression",
        }[text, str(version.id) == candidate]

    repair_jobs.dispatch(UUID(validation["id"]), runner=run)
    report = client.get(root).json()["validations"][0]
    assert report["status"] == "regressed"
    assert report["summary"]["regressed_cases"] == [2]
    assert report["summary"]["cases"][1]["candidate_output"] == "incorrect regression"
    assert client.post(f"{root}/adopt", json={"expected_draft_revision": 1, "adoption_mode": "validated"}).status_code == 409


def test_scenario_22_adoption_cannot_authorize_release_without_a_separate_frozen_check(queued_repair):
    root, payload = queued_repair
    details = client.get(root).json()
    workflow_id, candidate = details["workflow_id"], details["candidate_version_id"]
    validation = client.post(f"{root}/validations", json=payload).json()["validation"]
    repair_jobs.dispatch(UUID(validation["id"]), runner=lambda version, text: (
        "6.0" if text == "3+3" else "4.0" if str(version.id) == candidate else "5"
    ))
    adopted = client.post(f"{root}/adopt", json={"expected_draft_revision": 1, "adoption_mode": "validated"})
    assert adopted.status_code == 200, adopted.text
    publish = f"/api/workflows/{workflow_id}/publish"
    for proof in ({}, {"release_check_id": validation["id"]}):
        denied = client.post(publish, json={"version_id": candidate, **proof})
        assert denied.json()["detail"]["code"] == "release_check_required"
    assert client.post(f"/api/datasets/{payload['dataset_id']}/items", json={
        "input_text": "5+5", "expected_output": "10.0",
    }).status_code == 201
    check = client.post(f"{root}/release-checks", json={"dataset_id": payload["dataset_id"], "dataset_revision": 2})
    assert check.status_code == 201, check.text
    check_id = check.json()["id"]
    repair_jobs.dispatch(UUID(check_id), runner=lambda version, text: "6.0" if text == "3+3" else "10.0")
    result = client.post(publish, json={"version_id": candidate, "release_check_id": check_id})
    assert result.status_code == 200, result.text


def test_scenario_25_reused_dataset_and_new_rubric_keep_distinct_attempts(queued_repair):
    root, payload = queued_repair
    def run_attempt(options, output):
        job = client.post(f"{root}/validations", json=options).json()["validation"]
        repair_jobs.dispatch(UUID(job["id"]), runner=lambda *_: output)
        return job

    first = run_attempt(payload, "4.0")
    second = run_attempt({**payload, "evaluator": "valid_json"}, "{}")
    attempts = {row["id"]: row for row in client.get(root).json()["validations"]}
    assert first["snapshot_id"] != second["snapshot_id"]
    assert attempts[first["id"]]["summary"]["evaluator"] == "exact"
    summary = attempts[second["id"]]["summary"]
    assert summary["evaluator"] == "valid_json"
    assert summary["selection"] == {"prior_dataset_snapshots": 1, "focal_used_during_repair": True}
    assert summary["coverage"]["planned_arms"] == summary["coverage"]["scored_applicable_arms"] == 4


def test_scenario_25_experiment_uses_frozen_paired_evidence_without_release_authority(monkeypatch):
    import asyncio

    from app.services import experiment_runner

    workflow_id, run_id = _failed_run()
    repair_id = _candidate(workflow_id, run_id)
    repair = client.get(f"/api/run-repairs/{repair_id}").json()
    dataset = _dataset(workflow_id)
    items_url = f"/api/datasets/{dataset['dataset_id']}/items"
    assert client.post(items_url, json={"input_text": "5+5", "expected_output": "10.0"}).status_code == 201
    monkeypatch.setattr("app.api.experiments.schedule_task", lambda work: work.close())
    response = client.post("/api/experiments", json={
        "workflow_id": workflow_id, "dataset_id": dataset["dataset_id"], "kind": "regression",
        "version_id": repair["candidate_version_id"], "baseline_version_id": repair["base_version_id"],
        "evidence_evaluator": "exact",
    })
    assert response.status_code == 201, response.text
    assert client.post(items_url, json={"input_text": "late input", "expected_output": "late expectation"}).status_code == 201
    calls = []

    def run(version, text):
        calls.append((str(version.id), text))
        return {"3+3": "6.0", "5+5": "10.0"}[text]

    monkeypatch.setattr(experiment_runner, "execute_graph_text", run)
    experiment_id = response.json()["id"]
    asyncio.run(experiment_runner.run_experiment(UUID(experiment_id)))
    summary = client.get(f"/api/experiments/{experiment_id}").json()["summary"]
    assert summary["evidence_status"] == "passed"
    assert summary["publishable"] is False
    assert summary["coverage"]["scored_applicable_arms"] == 4
    first, second = [case["input"] for case in summary["cases"]]
    assert {first, second} == {"3+3", "5+5"}
    assert calls == [
        (repair["base_version_id"], first), (repair["candidate_version_id"], first),
        (repair["candidate_version_id"], second), (repair["base_version_id"], second),
    ]


@pytest.fixture
def queued_repair(monkeypatch):
    monkeypatch.setattr(repair_jobs, "_next_id", lambda: None)
    monkeypatch.setattr("app.api.run_repairs.settings.run_execution_mode", "worker")
    workflow_id, run_id = _failed_run()
    root = "/api/run-repairs/" + _candidate(workflow_id, run_id)
    return root, {"expected_output": "4.0", **_dataset(workflow_id)}


def test_scenario_19_worker_crash_resumes_from_committed_pairs(queued_repair):
    root, payload = queued_repair
    result = client.post(f"{root}/validations", json=payload).json()
    job_id = UUID(result["validation"]["id"])
    candidate_id = UUID(result["candidate_version_id"])

    class WorkerDied(BaseException):
        pass

    def interrupted(version, text):
        assert text == "2+2"
        return "4.0" if version.id == candidate_id else "5"

    commit = Session.commit

    def crash_on_checkpoint(session):
        commit(session)
        validation = session.get(models.RunRepairValidation, job_id)
        if validation.status == "running" and len(validation.summary_json["cases"]) == 1:
            raise WorkerDied()

    with patch.object(Session, "commit", crash_on_checkpoint):
        with pytest.raises(WorkerDied):
            repair_jobs.dispatch(job_id, runner=interrupted)

    with SessionLocal() as db:
        job = db.get(models.BackgroundJob, job_id)
        job.lease_expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
        db.commit()
    calls = []

    def resumed(version, text):
        calls.append((version.id, text))
        return "6.0"

    repair_jobs.dispatch(job_id, runner=resumed)
    assert [text for _, text in calls] == ["3+3", "3+3"]
    current = client.get(root).json()["validations"][0]
    assert current["status"] == "passed"
    assert current["snapshot_id"] == result["validation"]["snapshot_id"]


def test_scenario_19_expired_lease_never_replays_an_uncertain_arm(queued_repair):
    root, payload = queued_repair
    result = client.post(f"{root}/validations", json=payload).json()
    job_id = UUID(result["validation"]["id"])
    calls = []

    def interrupted(version, text):
        calls.append((version.id, text))
        with SessionLocal() as db:
            job = db.get(models.BackgroundJob, job_id)
            job.lease_expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
            db.commit()
        repair_jobs.dispatch(job_id, runner=lambda *_: pytest.fail("uncertain arm was replayed"))
        return "4.0"

    repair_jobs.dispatch(job_id, runner=interrupted)
    assert len(calls) == 1
    current = client.get(root).json()["validations"][0]
    assert current["status"] == "incomplete"
    assert current["summary"]["reason"] == "uncertain_execution"


def test_scenario_20_cancel_mid_run_and_reuse_keyed_validation(queued_repair):
    root, payload = queued_repair
    headers = {"Idempotency-Key": str(uuid4())}
    first = client.post(f"{root}/validations", json=payload, headers=headers)
    assert first.status_code == 200, first.text
    original = first.json()["validation"]
    assert client.post(f"{root}/validations", json=payload, headers=headers).json()["validation"] == original
    changed = client.post(f"{root}/validations", json={**payload, "expected_output": "5"}, headers=headers)
    assert changed.status_code == 409
    assert changed.json()["detail"]["code"] == "idempotency_conflict"
    cancel_url = f"{root}/validations/{original['id']}/cancel"
    calls = []

    def runner(version, text):
        calls.append((version.id, text))
        stopped = client.post(cancel_url).json()
        assert stopped["status"] == "cancelled"
        assert client.post(cancel_url).json() == stopped
        return "4.0"

    repair_jobs.dispatch(UUID(original["id"]), runner=runner)
    assert len(calls) == 1
    result = client.post(f"{root}/validations", json=payload, headers=headers).json()["validation"]
    assert result["status"] == "cancelled"
    assert result["summary"]["cases"] == []


def test_scenario_20_repair_mutation_keys_return_original_ids_and_reject_changed_payload():
    _, run_id = _failed_run()
    _, other_run_id = _failed_run()
    headers = {"Idempotency-Key": str(uuid4())}
    created = client.post("/api/run-repairs", json={"source_run_id": run_id}, headers=headers)
    assert created.status_code == 201, created.text
    root = "/api/run-repairs/" + created.json()["id"]
    assert client.post("/api/run-repairs", json={"source_run_id": other_run_id}, headers=headers).status_code == 409
    assert client.post(f"{root}/proposals", json={"graph_json": _graph("Fixed")}).status_code == 200
    proposal = client.get(root).json()["proposal"]["id"]
    candidate_request = {"proposal_id": proposal}
    candidate = client.post(f"{root}/candidate", json=candidate_request, headers=headers)
    assert candidate.status_code == 200, candidate.text
    changed = client.post(f"{root}/candidate", json={"proposal_id": str(uuid4())}, headers=headers)
    assert changed.json()["detail"]["code"] == "idempotency_conflict"
    adoption_request = {"expected_draft_revision": 1, "adoption_mode": "unvalidated", "acknowledge_unvalidated": True}
    adopted = client.post(f"{root}/adopt", json=adoption_request, headers=headers)
    assert adopted.status_code == 200, adopted.text
    assert client.post(f"{root}/adopt", json=adoption_request, headers=headers).json() == adopted.json()
    assert client.post(f"{root}/candidate", json=candidate_request, headers=headers).json() == candidate.json()
    assert client.post("/api/run-repairs", json={"source_run_id": run_id}, headers=headers).json() == created.json()
    assert client.post(f"{root}/adopt", json={**adoption_request, "adoption_mode": "validated"},
                       headers=headers).json()["detail"]["code"] == "idempotency_conflict"


def test_scenario_23_owner_isolation_for_source_repair_and_validation_rows(monkeypatch, queued_repair):
    root, payload = queued_repair
    validation = client.post(f"{root}/validations", json=payload).json()["validation"]
    source_id = client.get(root).json()["source_run_id"]
    other_owner = uuid4()
    monkeypatch.setitem(app.dependency_overrides, get_current_user_id, lambda: other_owner)
    assert client.post("/api/run-repairs", json={"source_run_id": source_id}).status_code == 404
    assert client.get(root).status_code == 404
    assert client.get(f"{root}/context").status_code == 404
    assert client.post(f"{root}/validations/{validation['id']}/cancel").status_code == 404


def test_scenario_23_viewer_cannot_create_or_erase_repairs(monkeypatch, queued_repair):
    root, _ = queued_repair
    repair = client.get(root).json()
    with SessionLocal() as db:
        owner_id = db.get(models.RunRepair, UUID(repair["id"])).user_id
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "aegis_api_key", "repair-editor-test")
    monkeypatch.setattr(settings, "aegis_api_key_user_map", json.dumps({
        "repair-viewer-test": {"user_id": str(owner_id), "role": "viewer"},
    }))
    headers = {"X-Aegis-API-Key": "repair-viewer-test"}
    assert client.get(root, headers=headers).status_code == 200
    assert client.post("/api/run-repairs", json={"source_run_id": repair["source_run_id"]}, headers=headers).status_code == 403
    assert client.delete(f"{root}/evidence", headers=headers).status_code == 403


def test_scenario_21_budget_timeout_stops_dispatch_and_cannot_pass(queued_repair):
    root, payload = queued_repair
    invalid = client.post(f"{root}/validations", json={**payload, "budget": {"timeout_seconds": True}})
    assert invalid.status_code == 422
    response = client.post(f"{root}/validations", json={**payload, "budget": {"timeout_seconds": 1}})
    assert response.status_code == 200, response.text
    job_id = UUID(response.json()["validation"]["id"])
    with SessionLocal() as db:
        db.get(models.RunRepairValidation, job_id).created_at = datetime.now(timezone.utc) - timedelta(seconds=2)
        db.commit()
    repair_jobs.dispatch(job_id, runner=lambda *_: pytest.fail("expired budget dispatched an arm"))
    result = client.get(root).json()["validations"][0]
    assert result["status"] == "incomplete"
    assert result["summary"]["reason"] == "timeout"
    assert result["summary"]["budget"]["consumed_cost_usd"] == 0


def test_scenario_18_revoked_pinned_evidence_cannot_render_or_authorize_adoption(queued_repair):
    root, payload = queued_repair
    workflow_id = UUID(client.get(root).json()["workflow_id"])
    with SessionLocal() as db:
        workflow = db.get(models.Workflow, workflow_id)
        document = models.KnowledgeSourceDocument(
            user_id=workflow.user_id, workflow_id=workflow_id, origin_kind="manual",
        )
        db.add(document)
        db.flush()
        version = stage_version(
            db, workflow.user_id, document=document, name="Pinned evidence",
            text="private pinned text", mime="text/plain", source_url=None, settings={},
        )
        activate_candidates(
            db, workflow.user_id, workflow_id=workflow_id,
            candidates=[version], settings={},
        )
        source_document_id = document.id
        db.commit()
    result = client.post(f"{root}/validations", json=payload).json()
    candidate = UUID(result["candidate_version_id"])
    repair_jobs.dispatch(UUID(result["validation"]["id"]), runner=lambda version, text: (
        "6.0" if text == "3+3" else "4.0" if version.id == candidate else "5"
    ))
    assert client.get(root).json()["validations"][0]["status"] == "passed"
    preview = client.get(f"{root}/context").json()
    with SessionLocal() as db:
        workflow = db.get(models.Workflow, workflow_id)
        deny_document(db, user_id=workflow.user_id, source_document_id=source_document_id,
                      workflow_id=workflow_id, reason="test_revocation")
        workflow.active_knowledge_revision_id = None
        db.commit()
    assert client.get(root).json()["validations"][0]["summary"] == {
        "reason": "source_revoked", "content_unavailable": True,
    }
    assert client.post(f"{root}/diagnosis", json={
        "consent": preview["selections"], "bundle_hash": preview["bundle_hash"],
    }).status_code == 409
    assert client.post(f"{root}/adopt", json={
        "expected_draft_revision": 1, "adoption_mode": "validated",
    }).status_code == 409


def test_scenario_24_owner_erasure_scrubs_queued_evidence_and_preserves_candidate(queued_repair):
    root, payload = queued_repair
    result = client.post(f"{root}/validations", json=payload).json()
    job_id = UUID(result["validation"]["id"])
    assert client.delete(f"{root}/evidence").status_code == 200
    repair_jobs.dispatch(job_id, runner=lambda *_: pytest.fail("erased evidence dispatched an arm"))
    repair = client.get(root).json()
    assert repair["proposal"] is None
    assert repair["candidate_version_id"] == result["candidate_version_id"]
    assert repair["validations"][0]["summary"] == {"reason": "evidence_erased", "content_unavailable": True}
    assert client.get(f"{root}/context").status_code == 409
    assert client.post(f"{root}/validations", json=payload).status_code == 409
    with SessionLocal() as db:
        rows = db.query(models.EvaluationSnapshotItem).filter_by(
            snapshot_id=UUID(result["validation"]["snapshot_id"]),
        ).all()
        assert rows and all(not row.input_text and row.expected_output is None for row in rows)


def test_owner_erasure_scrubs_shared_fixture_and_prevents_replay(queued_repair):
    root, payload = queued_repair
    workflow_id = client.get(root).json()["workflow_id"]
    fixture = client.post(f"/api/workflows/{workflow_id}/evaluation-fixture-sets", json={"records": [{
        "input_hash": graph_hash({"input": "2+2"}), "case_ordinal": 1, "ordinal": 1,
        "node_id": "n1", "tool": "http", "schema_version": "http_response_v1",
        "method": "GET", "url": "https://example.invalid", "response_status": 200,
        "response_body": "private fixture response",
    }]})
    assert fixture.status_code == 201, fixture.text
    fixture_id = fixture.json()["id"]
    payload = dict(payload, fixture_set_id=fixture_id)
    with SessionLocal() as db:
        workflow = db.get(models.Workflow, UUID(workflow_id))
        run = models.WorkflowRun(workflow_version_id=workflow.draft_version_id, status="failed", input_text="2+2")
        db.add(run)
        db.commit()
        other_root = "/api/run-repairs/" + _candidate(workflow_id, str(run.id))
    for repair_root in (root, other_root):
        started = client.post(f"{repair_root}/validations", json=payload)
        assert started.status_code == 200, started.text
    other_job_id = client.get(other_root).json()["validations"][0]["id"]
    assert client.delete(f"{root}/evidence").status_code == 200
    with SessionLocal() as db:
        row = db.get(models.EvaluationFixtureSet, UUID(fixture_id))
        assert row is not None and row.records_json == []
    repair_jobs.dispatch(UUID(other_job_id), runner=lambda *_: pytest.fail("erased fixture dispatched"))
    assert client.get(other_root).json()["validations"][0]["summary"] == {
        "reason": "evidence_erased", "content_unavailable": True,
    }
    rejected = client.post(f"{other_root}/validations", json=payload)
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["detail"]["code"] == "fixture_content_erased"


@pytest.mark.parametrize("kind", ["agent", "router", "classifier"])
def test_model_instruction_edits_reach_both_validation_arms(monkeypatch, kind):
    agent = kind == "agent"
    labels = {} if agent else {{"router": "routes", "classifier": "categories"}[kind]: ["before", "after"]}
    graph = valid_graph(
        [_node("model", kind, **({"instruction": "original prompt"} if agent else {}), **labels)]
        + ([] if agent else [_node("wrong", "transform", template="wrong"), _node("fixed", "transform", template="fixed")]),
        [] if agent else [
            _edge("before", "model", "wrong", "before"), _edge("after", "model", "fixed", "after"),
            _edge("wrong-end", "wrong", "end"),
        ],
    )
    workflow_id, run_id = _failed_run(graph)
    changed = deepcopy(graph)
    changed["nodes"][1]["data"]["instruction"] = "edited prompt"
    root = f"/api/run-repairs/{_candidate(workflow_id, run_id, changed)}"
    genai = MagicMock()
    monkeypatch.setattr("google.genai.Client", genai)
    generate = genai.return_value.models.generate_content

    def reply(*, config, **_):
        assert 0 < config.max_output_tokens <= 2048
        assert config.http_options.retry_options.attempts == 1
        edited = "edited prompt" in config.system_instruction
        if agent:
            answer = "fixed" if edited else "wrong"
        else:
            answer = json.dumps({"route": "after" if edited else "before", "reasoning": "mocked"})
        return MagicMock(text=answer, usage_metadata=None)

    generate.side_effect = reply
    response = client.post(f"{root}/validations", json={
        "expected_output": "fixed", **_dataset(workflow_id, text="another input", expected="fixed"),
    })
    assert response.status_code == 200, response.text
    validation = response.json()["validation"]
    assert validation["status"] == "passed", validation
    prompts = [call.kwargs["config"].system_instruction for call in generate.call_args_list]
    assert len(prompts) == 4
    assert sum("edited prompt" in prompt for prompt in prompts) == 2
    if not agent:
        suffix = {
            "router": 'Analyze the input and choose exactly one route from: "before", "after". Return the route key and brief reasoning.',
            "classifier": 'Classify the input into exactly one category from: "before", "after". Return the category key and brief reasoning.',
        }[kind]
        assert set(prompts) == {suffix, f"edited prompt\n\n{suffix}"}
    generate.reset_mock()
    exhausted = client.post(f"{root}/validations", json={
        "expected_output": "fixed", "budget": {"max_total_tokens": 1},
    }).json()["validation"]
    assert exhausted["status"] == "incomplete", exhausted
    assert exhausted["summary"]["reason"] == "token_budget_exceeded"
    generate.assert_not_called()


@pytest.mark.parametrize("tool_type,fixtures,allowed", [
    ("calculator", False, True), ("http", True, True), ("http", False, False), ("search", True, False),
])
def test_repair_agent_tools_only_allow_local_or_fixture_replay(tool_type, fixtures, allowed):
    graph = valid_graph([
        _node("agent", "agent", tools=[{"kind": "node", "nodeId": "tool"}]),
        _node("tool", "tool", toolType=tool_type),
    ])
    assert ("agent" not in run_repair._blocked_nodes(graph, fixtures=fixtures)) is allowed


def test_later_regression_revokes_validated_adoption(queued_repair):
    root, payload = queued_repair
    repair = client.get(root).json()
    candidate_id = UUID(repair["candidate_version_id"])
    for regress in (False, True):
        started = client.post(f"{root}/validations", json=payload)
        assert started.status_code == 200, started.text

        def execute(version, text):
            if text == "2+2":
                return "4.0" if version.id == candidate_id else "wrong"
            return "wrong" if regress and version.id == candidate_id else "6.0"

        repair_jobs.dispatch(UUID(started.json()["validation"]["id"]), runner=execute)
        latest = client.get(root).json()["validations"][0]
        assert latest["status"] == ("regressed" if regress else "passed"), latest
    result = client.post(f"{root}/adopt", json={"expected_draft_revision": 1, "adoption_mode": "validated"})
    assert result.status_code == 409, result.text
    with SessionLocal() as db:
        workflow = db.get(models.Workflow, UUID(repair["workflow_id"]))
        assert workflow.draft_version_id == UUID(repair["base_version_id"])
        assert workflow.published_version_id is None


@pytest.mark.parametrize("regression_count", [99, 100])
def test_case_cap_applies_after_focal_deduplication(queued_repair, regression_count):
    root, payload = queued_repair
    repair = client.get(root).json()
    dataset_id = UUID(payload["dataset_id"])
    with SessionLocal() as db:
        db.add_all([
            models.DatasetItem(dataset_id=dataset_id, input_text="2+2", expected_output="4.0",
                               tags={"source_run": repair["source_run_id"]})
            for _ in range(2)
        ] + [
            models.DatasetItem(dataset_id=dataset_id, input_text=str(i), expected_output=str(i))
            for i in range(regression_count - 1)
        ])
        db.commit()
    response = client.post(f"{root}/validations", json=payload)
    if regression_count == 100:
        assert response.status_code == 422, response.text
        assert response.json()["detail"] == {"code": "case_limit", "max_cases": 100}
    else:
        assert response.status_code == 200, response.text
        with SessionLocal() as db:
            snapshot = db.get(models.EvaluationSnapshot, UUID(response.json()["validation"]["snapshot_id"]))
            assert snapshot.item_count == 100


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


@pytest.mark.parametrize("kind, config, record, output", [
    ("integration", {"integrationType": "discord"}, {
        "tool": "discord", "schema_version": "chat_message_v1", "message": "2+2", "response_status": 204,
    }, "Discord 204"),
    ("integration", {"integrationType": "email"}, {
        "tool": "email", "schema_version": "email_message_v1", "subject": "Aegis notification", "body": "2+2",
        "delivery": "sent", "recipient_alias": "demo@example.invalid",
    }, "Email sent to demo@example.invalid"),
    ("integration", {"integrationType": "postgres", "integrationQuery": "SELECT {{input.text}}"}, {
        "tool": "postgres", "schema_version": "postgres_rows_v1", "query": "SELECT :p0", "binds": {"p0": "2+2"},
        "rows": [{"value": "2+2"}],
    }, '{"rows": [{"value": "2+2"}], "count": 1}'),
    ("tool", {"toolType": "http", "httpUrl": "https://example.invalid/", "httpMethod": "POST"}, {
        "tool": "http", "schema_version": "http_response_v1", "method": "POST", "url": "https://example.invalid/",
        "body": "2+2", "response_status": 201, "response_body": "created",
    }, "HTTP 201\ncreated"),
    ("human_approval", {}, {
        "tool": "human_approval", "schema_version": "human_approval_v1", "review": "2+2", "approved": True,
    }, "2+2"),
])
def test_scenario_15_registered_effects_use_typed_offline_fixtures(monkeypatch, kind, config, record, output):
    graph = valid_graph([_node("n1", kind, **config)])
    workflow_id, run_id = _failed_run(graph)
    candidate = deepcopy(graph)
    candidate["nodes"][1]["data"]["label"] = "Fixed"
    root = "/api/run-repairs/" + _candidate(workflow_id, run_id, candidate)

    def no_live_call(*_args, **_kwargs):
        pytest.fail("Live credential, network client, or approval accessed")

    for name in ("_load_credential", "get_http_client", "park_approval", "wait_for_approval",
                 "run_discord_integration", "run_email_integration", "run_postgres_integration"):
        monkeypatch.setattr(f"app.services.node_handlers.{name}", no_live_call)
    denied = client.post(f"{root}/validations", json={"expected_output": output}).json()["validation"]
    assert denied["summary"]["reason"] == "unsafe_graph"
    fixture_url = f"/api/workflows/{workflow_id}/evaluation-fixture-sets"
    call = {
        "input_hash": graph_hash({"input": "2+2"}), "case_ordinal": 1, "ordinal": 1, "node_id": "n1", **record,
    }
    assert client.post(fixture_url, json={"records": [dict(call, schema_version="unknown_v1")]}).status_code == 422
    fixture = client.post(fixture_url, json={"records": [call]})
    assert fixture.status_code == 201, fixture.text
    checked = client.post(f"{root}/validations", json={
        "expected_output": output, "fixture_set_id": fixture.json()["id"],
    }).json()["validation"]
    assert checked["status"] == "already_satisfied", checked
    assert [checked["summary"][arm] for arm in ("base_output", "candidate_output")] == [output, output]
    extra = client.post(fixture_url, json={"records": [call, dict(call, ordinal=2)]}).json()["id"]
    checked = client.post(f"{root}/validations", json={
        "expected_output": output, "fixture_set_id": extra,
    }).json()["validation"]
    assert checked["summary"]["reason"] == "fixture_mismatch"


def test_scenario_15_unknown_integration_is_blocked_even_in_fixture_mode():
    graph = valid_graph([_node("n1", "integration", integrationType="future_type")])
    assert run_repair._blocked_nodes(graph, fixtures=True) == ["n1"]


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
def test_scenario_09_concurrent_saves_block_new_artifacts(save_before):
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
def test_scenario_04_grounding_sends_only_approved_context_and_rejects_unverified_citations(genai):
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
    config = genai.return_value.models.generate_content.call_args.kwargs["config"]
    assert config["max_output_tokens"] <= 4096
    assert config["thinking_config"] == {"thinking_budget": 0}
    assert config["http_options"]["retry_options"] == {"attempts": 1}
    assert proposed.json()["changes"] == [
        {"node_id": "normalize", "field": "template", "before": "urgent", "after": "standard"},
    ]
    assert client.get(root).json()["candidate_version_id"] is None


@patch("google.genai.Client")
def test_scenario_21_diagnosis_blocks_budget_before_provider_dispatch(genai, monkeypatch):
    monkeypatch.setattr("app.services.repair_review.DIAGNOSIS_MAX_TOKENS", 256)
    _, run_id = _failed_run()
    repair = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()
    root = f"/api/run-repairs/{repair['id']}"
    context = client.get(f"{root}/context").json()
    result = client.post(f"{root}/diagnosis", json={
        "consent": context["selections"], "bundle_hash": context["bundle_hash"],
    })
    assert result.status_code == 422
    assert result.json()["detail"]["code"] == "diagnosis_budget_exceeded"
    genai.assert_not_called()


def test_scenario_02_historical_drift_uses_saved_base_and_labels_versions():
    workflow_id, run_id = _failed_run()
    with SessionLocal() as db:
        workflow = db.get(models.Workflow, UUID(workflow_id))
        workflow.published_version_id = workflow.draft_version_id
        db.commit()
    saved = client.post(f"/api/workflows/{workflow_id}/versions", json={
        "graph_json": _graph("Current draft"), "expected_draft_revision": 1,
    })
    assert saved.status_code == 200, saved.text
    repair = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()
    context = client.get(f"/api/run-repairs/{repair['id']}/context").json()
    assert context["versions"]["observed"] == 1
    assert context["versions"]["saved_base"] == 2
    assert context["versions"]["published"] == 1
    with SessionLocal() as db:
        assert repair["base_version_id"] == str(db.get(models.Workflow, UUID(workflow_id)).draft_version_id)


@pytest.mark.parametrize("tamper", ["model", "selections", "hash"])
def test_scenario_03_consent_integrity_blocks_changed_bundle(monkeypatch, tamper):
    _, run_id = _failed_run()
    repair_id = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()["id"]
    root = f"/api/run-repairs/{repair_id}"
    context = client.get(f"{root}/context?selections=input").json()
    payload = {"consent": context["selections"], "bundle_hash": context["bundle_hash"]}
    if tamper == "model":
        monkeypatch.setattr("app.services.repair_review.settings.gemini_model", "different-model")
    elif tamper == "selections":
        payload["consent"].append("output")
    else:
        payload["bundle_hash"] = "0" * 64
    monkeypatch.setattr("app.services.repair_jobs.diagnose", lambda _: pytest.fail("stale consent dispatched"))
    assert client.post(f"{root}/diagnosis", json=payload).status_code == 409


@patch("google.genai.Client")
def test_scenario_03_queued_diagnosis_rechecks_consent_before_dispatch(genai, monkeypatch):
    monkeypatch.setattr(repair_jobs, "_next_id", lambda: None)
    monkeypatch.setattr(settings, "run_execution_mode", "worker")
    _, run_id = _failed_run()
    repair = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()
    root = f"/api/run-repairs/{repair['id']}"
    context = client.get(f"{root}/context").json()
    queued = client.post(f"{root}/diagnosis", json={
        "consent": context["selections"], "bundle_hash": context["bundle_hash"],
    })
    assert queued.status_code == 202
    job_id = UUID(queued.json()["diagnosis_job"]["id"])
    monkeypatch.setattr(settings, "gemini_model", "replacement-model")
    repair_jobs.dispatch(job_id)
    current = client.get(root).json()
    assert current["diagnosis_job"]["status"] == "failed"
    assert current["diagnosis_job"]["reason"] == "context_changed"
    assert current["proposal"] is None
    genai.assert_not_called()


@patch("google.genai.Client")
def test_scenario_19_expired_diagnosis_lease_fences_late_proposal(genai, monkeypatch):
    monkeypatch.setattr(repair_jobs, "_next_id", lambda: None)
    monkeypatch.setattr(settings, "run_execution_mode", "worker")
    graph = valid_graph([{
        "id": "normalize", "position": {"x": 0, "y": 0},
        "data": {"label": "Normalize", "nodeType": "transform", "template": "urgent"},
    }])
    workflow = client.post("/api/workflows", json={"name": "Fenced diagnosis", "graph_json": graph}).json()
    with SessionLocal() as db:
        run = models.WorkflowRun(
            workflow_version_id=UUID(workflow["draft_version"]["id"]), status="failed", input_text="standard",
        )
        db.add(run)
        db.commit()
        run_id = str(run.id)
    root = "/api/run-repairs/" + client.post("/api/run-repairs", json={"source_run_id": run_id}).json()["id"]
    context = client.get(f"{root}/context").json()
    queued = client.post(f"{root}/diagnosis", json={
        "consent": context["selections"], "bundle_hash": context["bundle_hash"],
    })
    assert queued.status_code == 202
    job_id = UUID(queued.json()["diagnosis_job"]["id"])

    def expired(**_):
        with SessionLocal() as db:
            job = db.get(models.BackgroundJob, job_id)
            job.lease_expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
            db.commit()
        repair_jobs.dispatch(job_id)
        return MagicMock(text=json.dumps({
            "hypothesis": "The template may be too broad.", "evidence_ids": ["run.status"],
            "node_id": "normalize", "field": "template", "value": "standard",
        }))

    generate = genai.return_value.models.generate_content
    generate.side_effect = expired
    repair_jobs.dispatch(job_id)
    generate.assert_called_once()
    current = client.get(root).json()
    assert current["diagnosis_job"]["reason"] == "diagnosis_interrupted"
    assert current["proposal"] is None


def test_scenario_05_manual_repair_rejects_hidden_changes_without_diagnosing_model(monkeypatch):
    workflow_id, run_id = _failed_run()
    repair_id = client.post("/api/run-repairs", json={"source_run_id": run_id}).json()["id"]
    graph = _graph("Fixed")
    next(node for node in graph["nodes"] if node["id"] == "n1")["data"]["apiBase"] = "https://example.invalid"
    forbidden = client.post(f"/api/run-repairs/{repair_id}/proposals", json={"graph_json": graph})
    assert forbidden.status_code == 422
    assert forbidden.json()["detail"]["code"] == "unsupported_patch"
    assert client.post(f"/api/run-repairs/{repair_id}/proposals", json={"graph_json": _graph("Fixed")}).status_code == 200
    assert client.post(f"/api/run-repairs/{repair_id}/candidate").status_code == 200
    with patch("google.genai.Client") as genai:
        measured = client.post(f"/api/run-repairs/{repair_id}/validations", json={"expected_output": "4.0"})
        assert measured.status_code == 200, measured.text
        assert measured.json()["validation"]["status"] == "already_satisfied"
        genai.assert_not_called()
    monkeypatch.setattr("app.services.draft_graph.sync_workflow_schedule", lambda *_, **__: pytest.fail("schedule synced"))
    adopted = client.post(f"/api/run-repairs/{repair_id}/adopt", json={
        "expected_draft_revision": 1, "adoption_mode": "unvalidated", "acknowledge_unvalidated": True,
    })
    assert adopted.status_code == 200, adopted.text
    assert adopted.json()["state"] == "adopted"
    with SessionLocal() as db:
        assert db.get(models.Workflow, UUID(workflow_id)).published_version_id is None


def test_scenario_01_no_effect_open_or_context_preview():
    workflow_id, run_id = _failed_run()
    with patch("google.genai.Client") as genai:
        opened = client.post("/api/run-repairs", json={"source_run_id": run_id})
        assert opened.status_code == 201, opened.text
        preview = client.get(f"/api/run-repairs/{opened.json()['id']}/context?selections=input")
        assert preview.status_code == 200, preview.text
        assert [(item["id"], item["text"]) for item in preview.json()["evidence"] if item["id"].startswith("run.")] == [
            ("run.status", "failed"),
            ("run.input", "2+2"),
        ]
        genai.assert_not_called()
    with SessionLocal() as db:
        workflow = db.get(models.Workflow, UUID(workflow_id))
        assert workflow.draft_revision == 1
        assert workflow.published_version_id is None
        assert db.query(models.WorkflowRun).count() == 1
        assert db.query(models.BackgroundJob).count() == 0
        assert db.query(models.WorkflowVersion).count() == 1


def test_scenario_08_candidate_isolated_from_authoring_and_publication():
    workflow_id, run_id = _failed_run()
    before = client.get(f"/api/workflows/{workflow_id}").json()
    repair_id = _candidate(workflow_id, run_id)
    after = client.get(f"/api/workflows/{workflow_id}").json()
    assert after["draft_revision"] == before["draft_revision"]
    assert after["draft_version"] == before["draft_version"]
    repair = client.get(f"/api/run-repairs/{repair_id}").json()
    with SessionLocal() as db:
        workflow = db.get(models.Workflow, UUID(workflow_id))
        candidate = db.get(models.WorkflowVersion, UUID(repair["candidate_version_id"]))
        assert candidate.version_kind == "repair_candidate"
        assert candidate.version_number == before["draft_version"]["version_number"] + 1
        assert workflow.published_version_id is None and workflow.deployment is None
        assert db.query(models.WorkflowSchedule).count() == 0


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
