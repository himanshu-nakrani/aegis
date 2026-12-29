"""Fix-this-run. A repair may update the draft. It never publishes."""

from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.config import settings
from app.db.database import get_db
from app.db import models
from app.services import repair_jobs, repair_mutations
from app.services.draft_graph import graph_hash
from app.services.evaluation_fixtures import FixtureRecord, create_set
from app.services.paired_evidence import ComparisonMode, Evaluator, ExactBudget, preview_session_history
from app.services.repair_review import context_inventory, editable_config, review_graph
from app.services.run_repair import (
    _repair,
    add_proposal,
    adopt,
    capture_fixture_requests,
    check_requirements,
    create_candidate,
    execute_graph_text,
    open_repair,
    prepare_release_check,
    prepare_validation,
    public_repair,
    record_context,
    release_status,
    repair_release,
    require_current_base,
    validation_sources_allowed,
)

router = APIRouter(prefix="/api/run-repairs", tags=["run-repairs"])
fixture_router = APIRouter(prefix="/api/workflows", tags=["evaluation-fixtures"])
IdempotencyKey = Annotated[str | None, Header(alias="Idempotency-Key", min_length=1, max_length=128)]


class RepairCreate(BaseModel):
    source_run_id: UUID


class RepairContextBody(BaseModel):
    consent: list[str] = Field(max_length=3)
    bundle_hash: str | None = None


class RepairProposalBody(BaseModel):
    graph_json: dict
    origin: str = "manual"


class CandidateBody(BaseModel):
    proposal_id: UUID


class RepairValidationBody(BaseModel):
    model_config = {"extra": "forbid"}

    expected_output: str | None = None
    dataset_id: UUID | None = None
    dataset_revision: int | None = Field(default=None, ge=0)
    fixture_set_id: UUID | None = None
    budget: ExactBudget | None = None
    history_hash: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    evaluator: Evaluator = "exact"
    mode: ComparisonMode = "paired"


class RepairAdoptBody(BaseModel):
    expected_draft_revision: int
    adoption_mode: str
    acknowledge_unvalidated: bool = False


class ReleaseCheckBody(BaseModel):
    model_config = {"extra": "forbid"}

    dataset_id: UUID
    dataset_revision: int = Field(ge=0)
    fixture_set_id: UUID | None = None
    budget: ExactBudget | None = None


class FixtureSetBody(BaseModel):
    records: list[FixtureRecord] = Field(min_length=1, max_length=6400)


class FixtureRequestsBody(BaseModel):
    model_config = {"extra": "forbid"}

    purpose: Literal["repair_validation", "release_check"]
    dataset_id: UUID | None = None
    dataset_revision: int | None = Field(default=None, ge=0)
    expected_output: str | None = None
    evaluator: Evaluator = "exact"
    history_hash: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    records: list[FixtureRecord] = Field(default_factory=list, max_length=6400)


@fixture_router.post("/{workflow_id}/evaluation-fixture-sets", status_code=201)
def post_fixture_set(
    workflow_id: UUID, payload: FixtureSetBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    fixtures = create_set(db, workflow_id=workflow_id, user_id=user_id, records=payload.records)
    response = {"id": str(fixtures.id), "content_hash": fixtures.content_hash}
    db.commit()
    return response


@fixture_router.get("/{workflow_id}/release-status")
def get_release_status(
    workflow_id: UUID, version_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    workflow = db.query(models.Workflow).filter_by(id=workflow_id, user_id=user_id).first()
    version = db.query(models.WorkflowVersion).filter_by(id=version_id, workflow_id=workflow_id).first()
    if workflow is None or version is None:
        raise HTTPException(404, "Version not found")
    return release_status(db, workflow, version)


@router.post("", status_code=201)
def post_repair(
    payload: RepairCreate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    idempotency_key: IdempotencyKey = None,
):
    receipt = repair_mutations.reserve(
        db, owner_id=user_id, operation="create", key=idempotency_key, payload=payload.model_dump(mode="json"),
    )
    if receipt and receipt.result_json is not None:
        _repair(db, user_id, UUID(receipt.result_json["id"]))
        return receipt.result_json
    repair = open_repair(db, user_id=user_id, source_run_id=payload.source_run_id)
    body = public_repair(repair)
    if receipt:
        receipt.result_json = body
    db.commit()
    return body


@router.get("/{repair_id}")
def get_repair(
    repair_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    body = public_repair(repair)
    job = repair_jobs.diagnosis_jobs(db, repair).order_by(
        models.BackgroundJob.created_at.desc(), models.BackgroundJob.id.desc(),
    ).first()
    body["diagnosis_job"] = _diagnosis_job_out(job) if job else None
    body["validations"] = [_validation_out(db, row) for row in db.query(models.RunRepairValidation).filter_by(
        repair_id=repair.id,
    ).order_by(models.RunRepairValidation.created_at.desc(), models.RunRepairValidation.id.desc()).all()]
    base = db.get(models.WorkflowVersion, repair.base_version_id)
    workflow = db.get(models.Workflow, repair.workflow_id)
    run = db.get(models.WorkflowRun, repair.source_run_id) if repair.source_run_id else None
    published = db.get(models.WorkflowVersion, workflow.published_version_id) if workflow.published_version_id else None
    body.update(
        base_graph=base.graph_json, base_version_number=base.version_number,
        source_version_number=run.version.version_number if run else None,
        published_version_number=published.version_number if published else None,
        base_stale=workflow.draft_revision != repair.base_draft_revision and repair.state != "adopted",
        editable_fields=editable_config(base.graph_json, db=db, owner_id=repair.user_id),
        proposal=_proposal_out(db, repair, base.graph_json, workflow.knowledge_access_generation),
    )
    if repair.state == "adopted":
        body["release"] = repair_release(db, repair)
    elif repair.candidate_version_id:
        candidate = db.get(models.WorkflowVersion, repair.candidate_version_id)
        body["validation_requirements"] = check_requirements({"base": base, "candidate": candidate})
    return body


def _proposal_out(db, repair, base_graph, access_generation, proposal_id=None):
    proposals = db.query(models.RunRepairProposal).filter_by(repair_id=repair.id)
    if proposal_id is not None:
        proposals = proposals.filter_by(id=proposal_id)
    proposal = proposals.order_by(
        models.RunRepairProposal.ordinal.desc(),
    ).first()
    if proposal is None or proposal.proposed_graph_json is None:
        return None
    try:
        changes = review_graph(base_graph, proposal.proposed_graph_json, db=db, owner_id=repair.user_id)
    except HTTPException:
        changes = []
    diagnosis = proposal.diagnosis_json
    if diagnosis and diagnosis.get("knowledge_access_generation") != access_generation:
        diagnosis = None
    return {
        "id": str(proposal.id), "origin": proposal.origin, "changes": changes,
        "diagnosis": diagnosis,
    }


def _diagnosis_job_out(job: models.BackgroundJob) -> dict:
    detail = (job.result_json or {}).get("detail")
    return {
        "id": str(job.id), "status": job.status,
        "reason": detail.get("code") if isinstance(detail, dict) else None,
    }


@router.get("/{repair_id}/context")
def preview_context(
    repair_id: UUID, selections: str = "trace",
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return context_inventory(db, _repair(db, user_id, repair_id), selections.split(",") if selections else [])


@router.post("/{repair_id}/context")
def post_context(
    repair_id: UUID,
    payload: RepairContextBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    record_context(db, repair, consent=payload.consent, bundle_hash=payload.bundle_hash)
    db.commit()
    db.refresh(repair)
    return public_repair(repair)


@router.post("/{repair_id}/diagnosis")
def post_diagnosis(
    repair_id: UUID, payload: RepairContextBody,
    response: Response,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    if not payload.bundle_hash:
        raise HTTPException(409, {"code": "context_changed"})
    context = record_context(db, repair, consent=payload.consent, bundle_hash=payload.bundle_hash)
    if repair_jobs.diagnosis_jobs(db, repair).filter(models.BackgroundJob.status.in_(("queued", "running"))).first():
        raise HTTPException(409, {"code": "diagnosis_active"})
    job = repair_jobs.enqueue_diagnosis(db, repair, context)
    job_id = job.id
    db.commit()
    if settings.run_execution_mode == "inline":
        repair_jobs.dispatch(job_id)
        db.refresh(job)
        if job.status == "failed":
            raise HTTPException(job.result_json["status_code"], job.result_json["detail"])
        if job.status == "completed":
            base = db.get(models.WorkflowVersion, repair.base_version_id)
            workflow = db.get(models.Workflow, repair.workflow_id)
            return _proposal_out(
                db, repair, base.graph_json, workflow.knowledge_access_generation, UUID(job.result_json["proposal_id"]),
            )
    response.status_code = 202
    return {"diagnosis_job": _diagnosis_job_out(job)}


@router.post("/{repair_id}/proposals")
def post_proposal(
    repair_id: UUID,
    payload: RepairProposalBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    if payload.origin != "manual":
        raise HTTPException(422, {"code": "unsupported_origin"})
    add_proposal(
        db,
        repair,
        graph=payload.graph_json,
        origin=payload.origin,
    )
    db.commit()
    db.refresh(repair)
    return public_repair(repair)


@router.post("/{repair_id}/candidate")
def post_candidate(
    repair_id: UUID,
    payload: CandidateBody | None = None,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    idempotency_key: IdempotencyKey = None,
):
    repair = _repair(db, user_id, repair_id)
    receipt = repair_mutations.reserve(
        db, owner_id=user_id, operation="candidate", key=idempotency_key, repair_id=repair_id,
        payload=payload.model_dump(mode="json") if payload else {},
    )
    if receipt and receipt.result_json is not None:
        return receipt.result_json
    create_candidate(db, repair, proposal_id=payload.proposal_id if payload else None)
    body = public_repair(repair)
    if receipt:
        receipt.result_json = body
    db.commit()
    return body


@router.post("/{repair_id}/validations")
def post_validation(
    repair_id: UUID,
    payload: RepairValidationBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    idempotency_key: IdempotencyKey = None,
):
    repair = _repair(db, user_id, repair_id)
    payload_hash = None
    if idempotency_key:
        keyed_payload = payload.model_dump(mode="json")
        for field, default in (("evaluator", "exact"), ("mode", "paired"), ("history_hash", None)):
            if keyed_payload[field] == default:
                keyed_payload.pop(field)
        payload_hash = graph_hash(keyed_payload)
        original = repair_jobs.find_retry(db, repair, idempotency_key, payload_hash)
        if original is not None:
            return {**public_repair(repair), "validation": _validation_out(db, original)}
    validation = prepare_validation(
        db, repair,
        expected_output=payload.expected_output,
        dataset_id=payload.dataset_id,
        dataset_revision=payload.dataset_revision,
        fixture_set_id=payload.fixture_set_id,
        budget=payload.budget,
        history_hash=payload.history_hash,
        evaluator=payload.evaluator, mode=payload.mode,
    )
    validation_id = validation.id
    repair_jobs.enqueue(db, repair, validation, key=idempotency_key, payload_hash=payload_hash)
    db.commit()
    if settings.run_execution_mode == "inline":
        repair_jobs.dispatch(validation_id, runner=execute_graph_text)
    db.refresh(validation)
    db.refresh(repair)
    body = public_repair(repair)
    body["validation"] = _validation_out(db, validation)
    return body


@router.get("/{repair_id}/validation-context")
def get_validation_context(
    repair_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    run = db.get(models.WorkflowRun, repair.source_run_id) if repair.source_run_id else None
    if run is None or repair.state == "evidence_erased":
        raise HTTPException(409, {"code": "source_unavailable"})
    return preview_session_history(run)


@router.post("/{repair_id}/fixture-requests")
def post_fixture_requests(
    repair_id: UUID, payload: FixtureRequestsBody,
    db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id),
):
    options = payload.model_dump(exclude={"records"})
    return capture_fixture_requests(db, _repair(db, user_id, repair_id), records=payload.records, **options)


@router.post("/{repair_id}/release-checks", status_code=201)
def post_release_check(
    repair_id: UUID, payload: ReleaseCheckBody,
    db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id),
    idempotency_key: IdempotencyKey = None,
):
    repair = _repair(db, user_id, repair_id)
    key = f"release:{idempotency_key}" if idempotency_key else None
    payload_hash = graph_hash(payload.model_dump(mode="json", exclude_none=True)) if key else None
    if key:
        existing = repair_jobs.find_retry(db, repair, key, payload_hash)
        if existing:
            return _validation_out(db, existing)
    validation = prepare_release_check(
        db, repair, dataset_id=payload.dataset_id, dataset_revision=payload.dataset_revision,
        fixture_set_id=payload.fixture_set_id, budget=payload.budget,
    )
    repair_jobs.enqueue(db, repair, validation, key=key, payload_hash=payload_hash)
    check_id = validation.id
    db.commit()
    if settings.run_execution_mode == "inline":
        repair_jobs.dispatch(check_id, runner=execute_graph_text)
    db.refresh(validation)
    return _validation_out(db, validation)


def _validation_out(db: Session, validation: models.RunRepairValidation) -> dict:
    allowed = validation_sources_allowed(db, validation)
    return {
        "id": str(validation.id),
        "status": validation.status if allowed else "incomplete",
        "publishable": False,
        "candidate_version_id": str(validation.candidate_version_id),
        "candidate_version_number": db.query(models.WorkflowVersion.version_number).filter_by(
            id=validation.candidate_version_id,
        ).scalar(),
        "summary": validation.summary_json if allowed else {"reason": "source_revoked", "content_unavailable": True},
        "snapshot_id": str(validation.evaluation_snapshot_id),
        "base_manifest_id": str(validation.base_manifest_id),
        "candidate_manifest_id": str(validation.candidate_manifest_id),
    }


@router.post("/{repair_id}/validations/{validation_id}/cancel")
def cancel_validation(
    repair_id: UUID, validation_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    validation = db.query(models.RunRepairValidation).filter_by(id=validation_id, repair_id=repair.id).first()
    if validation is None:
        raise HTTPException(404, "Validation not found")
    repair_jobs.cancel(db, validation)
    db.commit()
    return _validation_out(db, validation)


@router.delete("/{repair_id}/evidence")
def erase_repair_evidence(
    repair_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    workflow = models.Workflow
    db.execute(update(workflow).where(
        workflow.id == repair.workflow_id, workflow.user_id == user_id,
    ).values(draft_revision=workflow.draft_revision))
    repair_jobs.diagnosis_jobs(db, repair).filter(models.BackgroundJob.status.in_(("queued", "running"))).update({
        "status": "cancelled", "lease_token": None, "lease_expires_at": None,
    }, synchronize_session=False)
    validations = db.query(models.RunRepairValidation).filter_by(repair_id=repair.id).all()
    fixture_ids = {
        fixture_id for validation in validations
        if (snapshot := db.get(models.EvaluationSnapshot, validation.evaluation_snapshot_id)) is not None
        and (fixture_id := (snapshot.plan_json or {}).get("fixture_set_id"))
    }
    if fixture_ids:
        db.query(models.EvaluationFixtureSet).filter(
            models.EvaluationFixtureSet.id.in_([UUID(value) for value in fixture_ids]),
            models.EvaluationFixtureSet.user_id == user_id,
            models.EvaluationFixtureSet.workflow_id == repair.workflow_id,
        ).update({"records_json": []})
        dependent = db.query(models.RunRepairValidation).join(
            models.EvaluationSnapshot,
            models.EvaluationSnapshot.id == models.RunRepairValidation.evaluation_snapshot_id,
        ).filter(
            models.EvaluationSnapshot.plan_json["fixture_set_id"].as_string().in_(fixture_ids),
            models.EvaluationSnapshot.user_id == user_id,
            models.EvaluationSnapshot.workflow_id == repair.workflow_id,
            models.RunRepairValidation.repair_id != repair.id,
        ).all()
        validations.extend(dependent)
    for validation in validations:
        repair_jobs.cancel(db, validation)
        db.refresh(validation)
        db.query(models.EvaluationSnapshotItem).filter_by(
            snapshot_id=validation.evaluation_snapshot_id,
        ).update({"input_text": "", "expected_output": None, "case_metadata_json": None})
        snapshot = db.get(models.EvaluationSnapshot, validation.evaluation_snapshot_id)
        snapshot.plan_json = dict(snapshot.plan_json or {}, content_unavailable=True)
        validation.status = "incomplete"
        validation.summary_json = {"reason": "evidence_erased", "content_unavailable": True}
    db.query(models.RunRepairContext).filter_by(repair_id=repair.id).update({
        "redacted_bundle_json": {"content_unavailable": True},
    })
    db.query(models.RunRepairProposal).filter_by(repair_id=repair.id).update({
        "diagnosis_json": None, "proposed_graph_json": None,
    })
    repair.state = "evidence_erased"
    db.commit()
    return public_repair(repair)


@router.post("/{repair_id}/adopt")
def post_adopt(
    repair_id: UUID,
    payload: RepairAdoptBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    idempotency_key: IdempotencyKey = None,
):
    repair = _repair(db, user_id, repair_id)
    if payload.adoption_mode == "unvalidated" and not payload.acknowledge_unvalidated:
        raise HTTPException(422, {"code": "unvalidated_acknowledgment_required"})
    receipt = repair_mutations.reserve(
        db, owner_id=user_id, operation="adopt", key=idempotency_key,
        payload=payload.model_dump(mode="json"), repair_id=repair_id,
    )
    if receipt and receipt.result_json is not None:
        return receipt.result_json
    adopt(
        db,
        repair,
        expected_revision=payload.expected_draft_revision,
        mode=payload.adoption_mode,
    )
    body = public_repair(repair)
    if receipt:
        receipt.result_json = body
    db.commit()
    return body
