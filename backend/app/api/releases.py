"""Immutable execution artifacts and server-authorized release checks."""
from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.db.database import get_db
from app.db.release_models import ReleaseCheck
from app.schemas.release import EvaluationSnapshotCreate, ExecutionManifestCreate, ReleaseCheckCreate, ReleasePolicyPut
from app.services import release_engine
from app.services.evaluation_snapshots import create_evaluation_snapshot, get_evaluation_snapshot, snapshot_item_body
from app.services.execution_manifests import create_execution_manifest, get_execution_manifest, manifest_dependency_summary

router = APIRouter(prefix="/api/workflows/{workflow_id}", tags=["releases"])


@router.get("/release-policy")
def release_policy(workflow_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return release_engine.get_release_policy(db, user_id, workflow_id)


@router.put("/release-policy")
def put_release_policy(workflow_id: UUID, payload: ReleasePolicyPut, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return {
        "configured": True, "revision": release_engine.put_release_policy(db, user_id, workflow_id, payload).revision,
        "policy": release_engine.get_release_policy(db, user_id, workflow_id)["policy"],
        "config_hash": release_engine.get_release_policy(db, user_id, workflow_id)["config_hash"],
    }


@router.post("/evaluation-snapshots", status_code=201)
def create_snapshot(workflow_id: UUID, payload: EvaluationSnapshotCreate, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    row = create_evaluation_snapshot(db, user_id, workflow_id, payload)
    return {"id": str(row.id), "content_hash": row.content_hash, "dataset_id": str(row.dataset_id), "dataset_revision": row.dataset_revision, "evaluator_hash": row.evaluator_hash, "item_count": row.item_count}


@router.get("/evaluation-snapshots/{snapshot_id}")
def get_snapshot(workflow_id: UUID, snapshot_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    row = get_evaluation_snapshot(db, user_id, snapshot_id, workflow_id=workflow_id)
    if row.content_erased_at is not None:
        raise HTTPException(status_code=410, detail={"code": "evidence_content_unavailable", "message": "Snapshot content was erased"})
    return {"id": str(row.id), "dataset_id": str(row.dataset_id), "dataset_revision": row.dataset_revision, "evaluator_hash": row.evaluator_hash, "item_count": row.item_count, "content_hash": row.content_hash, "items": [snapshot_item_body(item) for item in row.items]}


@router.delete("/evaluation-snapshots/{snapshot_id}/content")
def erase_snapshot(workflow_id: UUID, snapshot_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    from datetime import datetime, timezone
    row = get_evaluation_snapshot(db, user_id, snapshot_id, workflow_id=workflow_id)
    row.content_erased_at = datetime.now(timezone.utc)
    for item in row.items:
        item.input_text = ""
        item.expected_output = None
        item.session_context_json = []
        item.memory_context_json = {}
    db.commit()
    return {"id": str(row.id), "status": "content_erased", "reusable": False}


@router.post("/execution-manifests", status_code=201)
def create_manifest(workflow_id: UUID, payload: ExecutionManifestCreate, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    row = create_execution_manifest(db, user_id, workflow_id, payload.version_id)
    return {"id": str(row.id), "workflow_version_id": str(row.workflow_version_id), "content_hash": row.content_hash, "dependency_hash": row.dependency_hash, **manifest_dependency_summary(row)}


@router.get("/execution-manifests/{manifest_id}")
def get_manifest(workflow_id: UUID, manifest_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    row = get_execution_manifest(db, user_id, manifest_id, workflow_id=workflow_id)
    return {"id": str(row.id), "workflow_version_id": str(row.workflow_version_id), "content_hash": row.content_hash, "dependency_hash": row.dependency_hash, "runtime_fingerprint": row.runtime_fingerprint, "graph_hash": row.graph_hash, **manifest_dependency_summary(row)}


@router.post("/release-checks", status_code=202)
def create_check(workflow_id: UUID, payload: ReleaseCheckCreate, idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"), db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    check = release_engine.create_release_check(db, user_id, workflow_id, version_id=payload.version_id, expected_publication_generation=payload.expected_publication_generation, expected_policy_revision=payload.expected_policy_revision, idempotency_key=idempotency_key or "")
    return release_engine.serialize_release_check(db, user_id, check)


@router.get("/release-checks")
def list_checks(workflow_id: UUID, limit: int = Query(default=50, ge=1, le=100), db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    release_engine._owned_workflow(db, user_id, workflow_id)
    rows = db.query(ReleaseCheck).filter(ReleaseCheck.workflow_id == workflow_id, ReleaseCheck.user_id == user_id).order_by(ReleaseCheck.created_at.desc()).limit(limit).all()
    return {"items": [release_engine.serialize_release_check(db, user_id, row, include_items=False) for row in rows]}


@router.get("/release-checks/{check_id}")
def get_check(workflow_id: UUID, check_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return release_engine.serialize_release_check(db, user_id, release_engine.get_release_check(db, user_id, workflow_id, check_id))


@router.post("/release-checks/{check_id}/cancel")
async def cancel_check(workflow_id: UUID, check_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    check = await release_engine.cancel_release_check(db, user_id, workflow_id, check_id)
    return release_engine.serialize_release_check(db, user_id, check)


@router.get("/release-checks/{check_id}/items")
def check_items(workflow_id: UUID, check_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    from app.db.release_models import ExperimentCaseResult
    from app.services.release_engine import _case_report
    check = release_engine.get_release_check(db, user_id, workflow_id, check_id)
    rows = db.query(ExperimentCaseResult).filter(ExperimentCaseResult.experiment_id == check.experiment_id).order_by(ExperimentCaseResult.id).all()
    return {"items": [_case_report(row) | {"snapshot_item_id": str(row.snapshot_item_id), "arm": row.arm} for row in rows]}
