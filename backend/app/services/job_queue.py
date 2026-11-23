"""Database-backed background jobs with fenced leases and heartbeats."""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import or_, update
from sqlalchemy.orm import Session

from app.db import models
from app.db.database import SessionLocal

logger = logging.getLogger("aegis.jobs")
JOB_TYPES = frozenset({
    "knowledge_bulk_import", "knowledge_reindex", "rollup_backfill", "run_retention",
    "release_check", "run_repair_diagnosis", "knowledge_source_sync",
    "knowledge_source_access_check", "knowledge_revision_rebuild",
    "knowledge_source_purge", "knowledge_oauth_revoke",
})

_TERMINAL_JOB_STATUSES = frozenset({"completed", "failed", "cancelled"})


def due_job_ids() -> list[UUID]:
    now = datetime.now(timezone.utc)
    with SessionLocal() as db:
        return [row[0] for row in db.query(models.BackgroundJob.id).filter(
            models.BackgroundJob.status == "queued",
            models.BackgroundJob.cancel_requested_at.is_(None),
            or_(models.BackgroundJob.next_attempt_at.is_(None), models.BackgroundJob.next_attempt_at <= now),
        ).order_by(models.BackgroundJob.created_at, models.BackgroundJob.id).limit(100).all()]


def request_job_cancel(db: Session, job_id: UUID, user_id: UUID) -> models.BackgroundJob | None:
    now = datetime.now(timezone.utc)
    changed = db.execute(update(models.BackgroundJob).where(
        models.BackgroundJob.id == job_id,
        models.BackgroundJob.user_id == user_id,
        ~models.BackgroundJob.status.in_(_TERMINAL_JOB_STATUSES),
        models.BackgroundJob.cancel_requested_at.is_(None),
    ).values(cancel_requested_at=now)).rowcount
    db.commit()
    return get_job(db, job_id, user_id)


def create_job(db: Session, *, job_type: str, user_id: UUID | None = None,
               workflow_id: UUID | None = None, payload: dict[str, Any] | None = None,
               idempotency_key: str | None = None, commit: bool = True) -> models.BackgroundJob:
    if job_type not in JOB_TYPES:
        raise ValueError(f"Unsupported job type: {job_type}")
    if idempotency_key is not None:
        existing = db.query(models.BackgroundJob).filter(
            models.BackgroundJob.user_id == user_id,
            models.BackgroundJob.job_type == job_type,
            models.BackgroundJob.idempotency_key == idempotency_key,
        ).first()
        if existing is not None:
            return existing
    job = models.BackgroundJob(
        id=uuid4(), job_type=job_type, user_id=user_id, workflow_id=workflow_id,
        payload_json=payload or {}, idempotency_key=idempotency_key,
    )
    db.add(job)
    if commit:
        db.commit()
        db.refresh(job)
    return job


def get_job(db: Session, job_id: UUID, user_id: UUID | None = None) -> models.BackgroundJob | None:
    query = db.query(models.BackgroundJob).filter(models.BackgroundJob.id == job_id)
    if user_id is not None:
        query = query.filter(models.BackgroundJob.user_id == user_id)
    return query.first()


def mark_job_running(db: Session, job: models.BackgroundJob) -> None:
    now = datetime.now(timezone.utc)
    job.status = "running"
    job.started_at = now
    job.lease_token = uuid4()
    job.lease_expires_at = now + timedelta(seconds=60)
    job.heartbeat_at = now
    job.attempt_count += 1
    db.commit()


def mark_job_completed(db: Session, job: models.BackgroundJob, *, result: dict[str, Any] | None = None) -> None:
    job.status = "completed"
    job.result_json = result or {}
    job.completed_at = datetime.now(timezone.utc)
    job.error = None
    job.lease_token = None
    job.lease_expires_at = None
    db.commit()


def mark_job_failed(db: Session, job: models.BackgroundJob, error: str) -> None:
    job.status = "failed"
    job.error = error[:2000]
    job.completed_at = datetime.now(timezone.utc)
    job.lease_token = None
    job.lease_expires_at = None
    db.commit()


async def _execute_handler(job: models.BackgroundJob, lease_token: UUID) -> dict[str, Any]:
    if job.job_type == "knowledge_bulk_import":
        from app.services.knowledge_jobs import run_bulk_import_job
        return {"count": await asyncio.to_thread(run_bulk_import_job, job.workflow_id, (job.payload_json or {}).get("documents") or [])}
    if job.job_type == "knowledge_reindex":
        from app.services.knowledge_jobs import run_reindex_job
        return {"count": await asyncio.to_thread(run_reindex_job, job.workflow_id)}
    if job.job_type == "rollup_backfill":
        from app.services.rollup_backfill import backfill_rollups_for_user
        return await asyncio.to_thread(backfill_rollups_for_user, job.user_id)
    if job.job_type == "run_retention":
        from app.services.retention import purge_old_runs
        return {"deleted_runs": await asyncio.to_thread(purge_old_runs)}
    if job.job_type == "release_check":
        from app.services.release_engine import execute_release_check
        return await execute_release_check(job.id, lease_token=lease_token)
    if job.job_type == "run_repair_diagnosis":
        from app.services.run_repair import execute_diagnosis_job
        return await execute_diagnosis_job(job.id, lease_token=lease_token)
    if job.job_type.startswith("knowledge_"):
        from app.services.knowledge_revisions import execute_knowledge_job
        return await execute_knowledge_job(job.id, lease_token=lease_token)
    raise ValueError(f"Unhandled job type: {job.job_type}")


async def dispatch_job(job_id: UUID) -> None:
    db = SessionLocal()
    heartbeat_task = None
    try:
        now = datetime.now(timezone.utc)
        token = uuid4()
        claimed = db.execute(update(models.BackgroundJob).where(
            models.BackgroundJob.id == job_id,
            or_(
                models.BackgroundJob.status == "queued",
                (models.BackgroundJob.status == "running") & (models.BackgroundJob.lease_expires_at < now),
            ),
            or_(models.BackgroundJob.next_attempt_at.is_(None), models.BackgroundJob.next_attempt_at <= now),
            models.BackgroundJob.cancel_requested_at.is_(None),
        ).values(
            status="running", started_at=now, lease_token=token,
            lease_expires_at=now + timedelta(seconds=60), heartbeat_at=now,
            attempt_count=models.BackgroundJob.attempt_count + 1,
        )).rowcount
        db.commit()
        if claimed != 1:
            cancelled = db.execute(update(models.BackgroundJob).where(
                models.BackgroundJob.id == job_id,
                models.BackgroundJob.cancel_requested_at.is_not(None),
                models.BackgroundJob.status.in_(("queued", "running")),
            ).values(status="cancelled", completed_at=now)).rowcount
            db.commit()
            if cancelled:
                logger.info("Cancelled job %s", job_id)
            return
        job = db.get(models.BackgroundJob, job_id)

        async def heartbeat() -> None:
            while True:
                await asyncio.sleep(15)
                changed = db.execute(update(models.BackgroundJob).where(
                    models.BackgroundJob.id == job_id,
                    models.BackgroundJob.lease_token == token,
                    models.BackgroundJob.status == "running",
                ).values(heartbeat_at=datetime.now(timezone.utc),
                         lease_expires_at=datetime.now(timezone.utc) + timedelta(seconds=60))).rowcount
                db.commit()
                if changed != 1:
                    raise RuntimeError("Background job lease lost")

        heartbeat_task = asyncio.create_task(heartbeat())
        result = await _execute_handler(job, token)
        current = db.get(models.BackgroundJob, job_id)
        if current is None or current.lease_token != token:
            raise RuntimeError("Background job lease lost before finalization")
        if current.cancel_requested_at is not None or current.status == "cancelled":
            return
        if current.status in _TERMINAL_JOB_STATUSES:
            # Connector/repair adapters may commit their own terminal result as
            # part of the same domain transaction. The outer CAS must tolerate
            # that completion, but never overwrite it.
            return
        committed = db.execute(update(models.BackgroundJob).where(
            models.BackgroundJob.id == job_id,
            models.BackgroundJob.lease_token == token,
            models.BackgroundJob.status == "running",
            models.BackgroundJob.cancel_requested_at.is_(None),
        ).values(status="completed", result_json=result,
                 completed_at=datetime.now(timezone.utc), lease_token=None,
                 lease_expires_at=None)).rowcount
        db.commit()
        if committed != 1:
            raise RuntimeError("Background job lease lost before finalization")
    except Exception as exc:
        logger.exception("Job failed", extra={"job_id": str(job_id)})
        try:
            db.rollback()
            failed = db.execute(update(models.BackgroundJob).where(
                models.BackgroundJob.id == job_id,
                models.BackgroundJob.lease_token == token,
                models.BackgroundJob.status == "running",
            ).values(
                status="failed", error=str(exc)[:2000],
                completed_at=datetime.now(timezone.utc), lease_token=None,
                lease_expires_at=None,
            )).rowcount
            if failed == 1:
                db.commit()
            else:
                db.rollback()
        except Exception:
            logger.exception("Failed to persist job failure", extra={"job_id": str(job_id)})
    finally:
        if heartbeat_task is not None:
            heartbeat_task.cancel()
            try:
                await heartbeat_task
            except asyncio.CancelledError:
                pass
        db.close()