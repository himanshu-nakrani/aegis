"""Behavior tests for consent-free open, manual patch safety and repair CAS."""

from __future__ import annotations

import copy
from datetime import datetime, timezone
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker

from app.auth.deps import DEFAULT_DEV_USER_ID
from app.db import models
from app.db.database import Base
from app.db.repair_models import RunRepairOperation, RunRepairProposal
from app.services import run_repair as service
from app.schemas import repair as schema
from app.services.graph_defaults import wrap_graph_with_trigger_end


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
    version = models.WorkflowVersion(id=uuid4(), workflow_id=workflow.id, version_number=1, graph_json=graph)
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
    assert context.consent_json is None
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
    monkeypatch.setattr(service, "integrate_manifests", lambda *_args, **_kwargs: {
        "base_manifest_id": "base-manifest", "candidate_manifest_id": "candidate-manifest",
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
    assert manifests["candidate_manifest_id"] == "candidate-manifest"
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
