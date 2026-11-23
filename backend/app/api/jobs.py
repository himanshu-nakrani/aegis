"""Background job status API."""

from __future__ import annotations
from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException

from app.auth.deps import get_current_user_id, get_owner_user_id
from app.db.database import get_db
from app.services.job_queue import get_job, request_job_cancel
from sqlalchemy.orm import Session

router = APIRouter(prefix="/api/jobs", tags=["jobs"])

_SENSITIVE_PAYLOAD_KEYS = {
    "token", "access_token", "refresh_token", "api_key", "secret",
    "secret_access_key", "session_token", "authorization", "cookie",
    "client_secret", "password", "encrypted_token_json",
}


def _public_payload(value):
    if isinstance(value, dict):
        return {
            str(key): None if str(key).lower() in _SENSITIVE_PAYLOAD_KEYS else _public_payload(child)
            for key, child in value.items()
        }
    if isinstance(value, list):
        return [_public_payload(child) for child in value]
    return value


def _job_status(job):
    return {
        "id": str(job.id),
        "job_type": job.job_type,
        "status": job.status,
        "workflow_id": str(job.workflow_id) if job.workflow_id else None,
        "payload": _public_payload(job.payload_json or {}),
        "result": _public_payload(job.result_json or {}),
        "error": job.error,
        "created_at": job.created_at,
        "started_at": job.started_at,
        "completed_at": job.completed_at,
        "cancel_requested_at": job.cancel_requested_at,
    }


@router.get("/{job_id}")
def job_status(
    job_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    job = get_job(db, job_id, user_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return _job_status(job)


@router.post("/{job_id}/cancel", status_code=202)
def cancel_job(
    job_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_owner_user_id),
):
    job = request_job_cancel(db, job_id, user_id)
    if job is None or job.user_id != user_id:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.status == "queued":
        job.status = "cancelled"
        job.completed_at = datetime.now(timezone.utc)
        db.commit()
    return _job_status(job)