"""Fix-this-run. A repair may update the draft. It never publishes."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.config import settings
from app.db.database import get_db
from app.db.models import RunRepairValidation
from app.services import repair_jobs
from app.services.evaluation_fixtures import FixtureRecord, create_set
from app.services.run_repair import (
    _repair,
    add_proposal,
    adopt,
    create_candidate,
    execute_graph_text,
    open_repair,
    prepare_validation,
    public_repair,
    record_context,
)

router = APIRouter(prefix="/api/run-repairs", tags=["run-repairs"])
fixture_router = APIRouter(prefix="/api/workflows", tags=["evaluation-fixtures"])


class RepairCreate(BaseModel):
    source_run_id: UUID


class RepairContextBody(BaseModel):
    consent: list[str] = Field(min_length=1)


class RepairProposalBody(BaseModel):
    graph_json: dict
    origin: str = "manual"
    diagnosis: dict | None = None


class RepairValidationBody(BaseModel):
    expected_output: str | None = None
    dataset_id: UUID | None = None
    dataset_revision: int | None = Field(default=None, ge=0)
    fixture_set_id: UUID | None = None


class RepairAdoptBody(BaseModel):
    expected_draft_revision: int
    adoption_mode: str


class FixtureSetBody(BaseModel):
    records: list[FixtureRecord] = Field(min_length=1, max_length=3200)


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


@router.post("", status_code=201)
def post_repair(
    payload: RepairCreate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = open_repair(db, user_id=user_id, source_run_id=payload.source_run_id)
    db.commit()
    db.refresh(repair)
    return public_repair(repair)


@router.get("/{repair_id}")
def get_repair(
    repair_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    body = public_repair(repair)
    body["validations"] = [_validation_out(row) for row in db.query(RunRepairValidation).filter_by(
        repair_id=repair.id,
    ).order_by(RunRepairValidation.created_at.desc(), RunRepairValidation.id.desc()).all()]
    return body


@router.post("/{repair_id}/context")
def post_context(
    repair_id: UUID,
    payload: RepairContextBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    record_context(db, repair, consent=payload.consent)
    db.commit()
    db.refresh(repair)
    return public_repair(repair)


@router.post("/{repair_id}/proposals")
def post_proposal(
    repair_id: UUID,
    payload: RepairProposalBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    add_proposal(
        db,
        repair,
        graph=payload.graph_json,
        origin=payload.origin,
        diagnosis=payload.diagnosis,
    )
    db.commit()
    db.refresh(repair)
    return public_repair(repair)


@router.post("/{repair_id}/candidate")
def post_candidate(
    repair_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    create_candidate(db, repair)
    db.commit()
    db.refresh(repair)
    return public_repair(repair)


@router.post("/{repair_id}/validations")
def post_validation(
    repair_id: UUID,
    payload: RepairValidationBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    validation = prepare_validation(
        db, repair,
        expected_output=payload.expected_output,
        dataset_id=payload.dataset_id,
        dataset_revision=payload.dataset_revision,
        fixture_set_id=payload.fixture_set_id,
    )
    validation_id = validation.id
    repair_jobs.enqueue(db, repair, validation)
    db.commit()
    if settings.run_execution_mode == "inline":
        repair_jobs.dispatch(validation_id, runner=execute_graph_text)
    db.refresh(validation)
    db.refresh(repair)
    body = public_repair(repair)
    body["validation"] = _validation_out(validation)
    return body


def _validation_out(validation: RunRepairValidation) -> dict:
    return {
        "id": str(validation.id),
        "status": validation.status,
        "publishable": False,
        "summary": validation.summary_json,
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
    validation = db.query(RunRepairValidation).filter_by(id=validation_id, repair_id=repair.id).first()
    if validation is None:
        raise HTTPException(404, "Validation not found")
    repair_jobs.cancel(db, validation)
    db.commit()
    return _validation_out(validation)


@router.post("/{repair_id}/adopt")
def post_adopt(
    repair_id: UUID,
    payload: RepairAdoptBody,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    repair = _repair(db, user_id, repair_id)
    adopt(
        db,
        repair,
        expected_revision=payload.expected_draft_revision,
        mode=payload.adoption_mode,
    )
    db.commit()
    db.refresh(repair)
    return public_repair(repair)
