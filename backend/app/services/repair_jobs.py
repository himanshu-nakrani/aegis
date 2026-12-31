"""Fenced durable repair comparisons, backed by the shared job table."""

import asyncio
import logging
from asyncio import to_thread
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import and_, or_, update
from sqlalchemy.orm import Session

from app.db import models
from app.db.database import SessionLocal
from app.services.repair_review import context_inventory, diagnose
from app.services.run_repair import ArmRunner, add_proposal, execute_graph_text, execute_validation, require_current_base

JOB_TYPE = "repair_comparison"
DIAGNOSIS_JOB_TYPE = "repair_diagnosis"
JOB_TYPES = (JOB_TYPE, DIAGNOSIS_JOB_TYPE)
LEASE = timedelta(seconds=60)
DIAGNOSIS_LEASE = timedelta(seconds=120)
logger = logging.getLogger("aegis.repair_jobs")


class LeaseLost(Exception):
    pass


def find_retry(
    db: Session, repair: models.RunRepair, key: str, payload_hash: str,
) -> models.RunRepairValidation | None:
    model = models.Workflow
    db.execute(update(model).where(
        model.id == repair.workflow_id, model.user_id == repair.user_id,
    ).values(draft_revision=model.draft_revision))
    validation, job = models.RunRepairValidation, models.BackgroundJob
    row = db.query(validation, job.payload_hash).join(job, job.id == validation.id).filter(
        validation.repair_id == repair.id, job.job_type == JOB_TYPE, job.idempotency_key == key,
    ).one_or_none()
    if row is None:
        return None
    if row.payload_hash != payload_hash:
        raise HTTPException(409, {"code": "idempotency_conflict"})
    return row[0]


def enqueue(
    db: Session, repair: models.RunRepair, validation: models.RunRepairValidation,
    *, key: str | None = None, payload_hash: str | None = None,
) -> None:
    db.add(models.BackgroundJob(
        id=validation.id, job_type=JOB_TYPE, user_id=repair.user_id, workflow_id=repair.workflow_id,
        status="queued", idempotency_key=key, payload_hash=payload_hash,
    ))


def enqueue_diagnosis(
    db: Session, repair: models.RunRepair, context: models.RunRepairContext,
) -> models.BackgroundJob:
    job = models.BackgroundJob(
        job_type=DIAGNOSIS_JOB_TYPE, user_id=repair.user_id, workflow_id=repair.workflow_id,
        status="queued", payload_json={"repair_id": str(repair.id), "context_id": str(context.id)},
        created_at=datetime.now(timezone.utc),
    )
    db.add(job)
    db.flush()
    return job


def diagnosis_jobs(db: Session, repair: models.RunRepair):
    return db.query(models.BackgroundJob).filter(
        models.BackgroundJob.job_type == DIAGNOSIS_JOB_TYPE,
        models.BackgroundJob.user_id == repair.user_id, models.BackgroundJob.workflow_id == repair.workflow_id,
        models.BackgroundJob.payload_json["repair_id"].as_string() == str(repair.id),
    )


def _diagnosis_context(db: Session, job: models.BackgroundJob) -> tuple[models.RunRepair, dict]:
    repair = db.get(models.RunRepair, UUID(job.payload_json["repair_id"]))
    context = db.get(models.RunRepairContext, UUID(job.payload_json["context_id"]))
    if repair is None or context is None or repair.user_id != job.user_id or context.repair_id != repair.id:
        raise HTTPException(404, {"code": "context_unavailable"})
    require_current_base(db, repair)
    bundle = context_inventory(db, repair, context.consent_json["categories"])
    if bundle["bundle_hash"] != context.consent_json["bundle_hash"]:
        raise HTTPException(409, {"code": "context_changed"})
    return repair, bundle


def _run_diagnosis(db: Session, job: models.BackgroundJob, token: UUID) -> None:
    status, outcome = "failed", {"status_code": 409, "detail": {"code": "diagnosis_interrupted"}}
    try:
        if job.attempt_count == 1:
            _, bundle = _diagnosis_context(db, job)
            db.commit()
            result = diagnose(bundle)
            db.expire_all()
            repair, current_bundle = _diagnosis_context(db, job)
            base = db.get(models.WorkflowVersion, repair.base_version_id)
            graph = deepcopy(base.graph_json)
            node = next(node for node in graph["nodes"] if node["id"] == result.node_id)
            node["data"][result.field] = result.value
            proposal = add_proposal(db, repair, graph=graph, origin="assist", diagnosis={
                "hypothesis": result.hypothesis, "evidence": [
                    entry for entry in current_bundle["evidence"] if entry["id"] in result.evidence_ids
                ],
                "knowledge_access_generation": current_bundle["knowledge_access_generation"],
            })
            status, outcome = "completed", {"proposal_id": str(proposal.id)}
    except HTTPException as exc:
        db.rollback()
        outcome = {"status_code": exc.status_code, "detail": exc.detail}
    now = datetime.now(timezone.utc)
    model = models.BackgroundJob
    fenced = db.execute(update(model).where(
        model.id == job.id, model.status == "running", model.lease_token == token,
        model.lease_expires_at > now,
    ).values(
        status=status, result_json=outcome, completed_at=now, lease_token=None, lease_expires_at=None,
    ).execution_options(synchronize_session=False)).rowcount
    if fenced:
        db.commit()
    else:
        db.rollback()


def _claimable(now):
    job = models.BackgroundJob
    return and_(job.job_type.in_(JOB_TYPES), or_(
        job.status == "queued",
        and_(job.status == "running", job.lease_expires_at <= now),
    ))


def dispatch(job_id: UUID, *, runner: ArmRunner = execute_graph_text) -> None:
    db = SessionLocal(expire_on_commit=False)
    token = uuid4()
    job = models.BackgroundJob
    now = datetime.now(timezone.utc)
    try:
        job_type = db.query(job.job_type).filter(job.id == job_id).scalar()
        lease = DIAGNOSIS_LEASE if job_type == DIAGNOSIS_JOB_TYPE else LEASE
        claimed = db.execute(update(job).where(job.id == job_id, _claimable(now)).values(
            status="running", lease_token=token, started_at=now,
            lease_expires_at=now + lease, attempt_count=job.attempt_count + 1,
        )).rowcount
        if not claimed:
            return
        db.commit()
        if job_type == DIAGNOSIS_JOB_TYPE:
            _run_diagnosis(db, db.get(job, job_id), token)
            return
        validation = db.get(models.RunRepairValidation, job_id)
        last_summary = validation.summary_json

        def checkpoint(status: str, summary: dict) -> None:
            nonlocal last_summary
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
            last_summary = summary

        try:
            execute_validation(db, validation, runner=runner, checkpoint=checkpoint)
        except LeaseLost:
            return
        except Exception:
            db.rollback()
            logger.exception("Repair comparison failed", extra={"job_id": str(job_id)})
            try:
                checkpoint("incomplete", dict(last_summary, reason="worker_failure"))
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
            job_id = await to_thread(_next_id)
            if job_id:
                await to_thread(dispatch, job_id)
                continue
        except Exception:
            logger.exception("Repair worker tick failed")
        await asyncio.sleep(2)
