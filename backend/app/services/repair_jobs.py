"""Fenced durable repair comparisons, backed by the shared job table."""

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

from sqlalchemy import and_, or_, update
from sqlalchemy.orm import Session

from app.db import models
from app.db.database import SessionLocal
from app.services.run_repair import ArmRunner, execute_graph_text, execute_validation

JOB_TYPE = "repair_comparison"
LEASE = timedelta(seconds=90)
logger = logging.getLogger("aegis.repair_jobs")


class LeaseLost(Exception):
    pass


def enqueue(db: Session, repair: models.RunRepair, validation: models.RunRepairValidation) -> None:
    db.add(models.BackgroundJob(
        id=validation.id, job_type=JOB_TYPE, user_id=repair.user_id, workflow_id=repair.workflow_id,
        status="queued",
    ))


def _claimable(now):
    job = models.BackgroundJob
    return and_(job.job_type == JOB_TYPE, or_(
        job.status == "queued",
        and_(job.status == "running", job.lease_expires_at <= now),
    ))


def dispatch(job_id: UUID, *, runner: ArmRunner = execute_graph_text) -> None:
    db = SessionLocal(expire_on_commit=False)
    token = uuid4()
    job = models.BackgroundJob
    now = datetime.now(timezone.utc)
    try:
        claimed = db.execute(update(job).where(job.id == job_id, _claimable(now)).values(
            status="running", lease_token=token, started_at=now,
            lease_expires_at=now + LEASE, attempt_count=job.attempt_count + 1,
        )).rowcount
        if not claimed:
            return
        db.commit()
        validation = db.get(models.RunRepairValidation, job_id)

        def checkpoint(status: str, summary: dict) -> None:
            now = datetime.now(timezone.utc)
            values = (
                {"heartbeat_at": now, "lease_expires_at": now + LEASE}
                if status == "running"
                else {"status": "completed", "completed_at": now, "lease_token": None, "lease_expires_at": None}
            )
            fenced = db.execute(update(job).where(
                job.id == job_id, job.status == "running", job.lease_token == token,
                job.lease_expires_at > now,
            ).values(**values)).rowcount
            if not fenced:
                db.rollback()
                raise LeaseLost()
            db.execute(update(models.RunRepairValidation).where(
                models.RunRepairValidation.id == job_id,
            ).values(status=status, summary_json=summary))
            db.commit()

        try:
            execute_validation(db, validation, runner=runner, checkpoint=checkpoint)
        except LeaseLost:
            return
        except Exception:
            db.rollback()
            logger.exception("Repair comparison failed", extra={"job_id": str(job_id)})
            try:
                checkpoint("incomplete", dict(validation.summary_json, reason="worker_failure"))
            except LeaseLost:
                return
    finally:
        db.close()


def cancel(db: Session, validation: models.RunRepairValidation) -> None:
    job = models.BackgroundJob
    now = datetime.now(timezone.utc)
    stopped = db.execute(update(job).where(
        job.id == validation.id, job.job_type == JOB_TYPE, job.status.in_(["queued", "running"]),
    ).values(
        status="cancelled", cancel_requested_at=now, completed_at=now, lease_token=None,
    )).rowcount
    if stopped:
        db.refresh(validation)
        validation.status = "cancelled"
        validation.summary_json = dict(validation.summary_json, reason="cancelled")


def _next_id() -> UUID | None:
    with SessionLocal() as db:
        row = db.query(models.BackgroundJob.id).filter(
            _claimable(datetime.now(timezone.utc)),
        ).order_by(models.BackgroundJob.created_at).first()
        return row[0] if row else None


async def worker_loop() -> None:
    while True:
        try:
            job_id = await asyncio.to_thread(_next_id)
            if job_id:
                await asyncio.to_thread(dispatch, job_id)
                continue
        except Exception:
            logger.exception("Repair worker tick failed")
        await asyncio.sleep(2)
