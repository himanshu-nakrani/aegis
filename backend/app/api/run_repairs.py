"""Owner-scoped human-directed run repair endpoints.

Parent integration registers ``router`` and imports ``app.db.repair_models`` into
SQLAlchemy metadata before create_all/autogenerate. GET performs no model/tool
calls; every mutation requires editor authorization and Idempotency-Key, and
post-open mutations additionally require the current repair ETag.
"""

from __future__ import annotations

from typing import Any, Callable
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from fastapi.routing import APIRoute
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.config import settings
from app.db.database import get_db
from app.db.repair_models import RunRepair, RunRepairOperation
from app.schemas import repair as schema
from app.services import run_repair as service
from app.services.async_tasks import schedule_task
from app.services.run_repair import RepairError


class RepairRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def handler(request):
            try:
                return await original(request)
            except RepairError as exc:
                return JSONResponse(status_code=exc.status, content=exc.body())

        return handler


router = APIRouter(prefix="/api/run-repairs", tags=["run-repairs"], route_class=RepairRoute)


def _mutate(
    *,
    repair_id: UUID,
    request: Request,
    response: Response,
    payload: Any,
    idempotency_key: str | None,
    operation: str,
    default_status: int,
    db: Session,
    user_id: UUID,
    function: Callable[..., Any],
    after_commit: Callable[[Any], None] | None = None,
) -> dict[str, Any]:
    repair = service.get_owned_repair(db, repair_id, user_id)
    key = idempotency_key or ""
    receipt = service.idempotency_replay(
        db, user_id=user_id, operation=operation, key=key,
        payload=payload.model_dump(mode="json"),
    )
    if receipt:
        saved = receipt.result_resource_ids_json.get("response")
        if isinstance(saved, dict):
            response.status_code = receipt.http_status
            response.headers["ETag"] = request.headers.get("if-match", service.repair_etag(repair))
            return saved
    service.require_precondition(repair, request.headers.get("if-match"))
    # durable_operation commits the state mutation and this receipt together.
    result = function(db=db, repair=repair, user_id=user_id, payload=payload, key=key)
    db.refresh(repair)
    saved_receipt = db.query(RunRepairOperation).filter(
        RunRepairOperation.user_id == user_id,
        RunRepairOperation.operation == operation,
        RunRepairOperation.idempotency_key == key,
    ).first()
    if not saved_receipt or not isinstance(saved_receipt.result_resource_ids_json.get("response"), dict):
        raise RepairError(500, "receipt_unavailable", "The mutation did not produce a response receipt.")
    response.status_code = default_status
    response.headers["ETag"] = service.repair_etag(repair)
    if after_commit:
        after_commit(result)
    return saved_receipt.result_resource_ids_json["response"]


@router.post("", status_code=201)
def open_repair(payload: schema.OpenRepairRequest, response: Response,
                idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
                db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    repair = service.open_repair(db, user_id=user_id, payload=payload, key=idempotency_key or "")
    response.headers["ETag"] = service.repair_etag(repair)
    return service.serialize_repair(db, repair)


@router.get("")
def list_repairs(workflow_id: UUID | None = None, source_run_id: UUID | None = None,
                 cursor: str | None = Query(default=None, max_length=256),
                 limit: int = Query(default=50, ge=1, le=100),
                 db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    query = db.query(RunRepair).filter(RunRepair.user_id == user_id)
    if workflow_id:
        service.get_owned_workflow(db, workflow_id, user_id)
        query = query.filter(RunRepair.workflow_id == workflow_id)
    if source_run_id:
        query = query.filter(RunRepair.source_run_id == source_run_id)
    rows = query.order_by(RunRepair.created_at.desc(), RunRepair.id.desc()).limit(limit + 1).all()
    if cursor:
        try:
            marker = service.get_owned_repair(db, UUID(cursor), user_id)
        except ValueError as exc:
            raise RepairError(422, "invalid_cursor", "Cursor is invalid.") from exc
        rows = [row for row in rows if (row.created_at, str(row.id)) < (marker.created_at, str(marker.id))]
    items = rows[:limit]
    return {
        "items": [service.serialize_repair(db, row, full=False) for row in items],
        "next_cursor": str(items[-1].id) if len(rows) > limit and items else None,
    }


@router.get("/{repair_id}")
def get_repair(repair_id: UUID, response: Response,
               db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    repair = service.get_owned_repair(db, repair_id, user_id)
    service.reconcile_terminal_diagnosis(db, repair)
    response.headers["ETag"] = service.repair_etag(repair)
    return service.serialize_repair(db, repair)


@router.post("/{repair_id}/contexts", status_code=201)
def create_context(repair_id: UUID, payload: schema.CreateContextRequest, request: Request, response: Response,
                   idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
                   db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return _mutate(repair_id=repair_id, request=request, response=response, payload=payload,
                   idempotency_key=idempotency_key, operation="context", default_status=201,
                   db=db, user_id=user_id, function=service.create_context)


@router.post("/{repair_id}/proposals", status_code=201)
def create_proposal(repair_id: UUID, payload: schema.ManualProposalRequest, request: Request, response: Response,
                    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
                    db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return _mutate(repair_id=repair_id, request=request, response=response, payload=payload,
                   idempotency_key=idempotency_key, operation="proposal", default_status=201,
                   db=db, user_id=user_id, function=service.create_proposal)


@router.post("/{repair_id}/diagnoses", status_code=202)
def diagnose(repair_id: UUID, payload: schema.DiagnoseRequest, request: Request, response: Response,
             idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
             db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    def dispatch(job):
        if settings.run_execution_mode == "inline":
            schedule_task(service.dispatch_diagnosis(job.id))
    return _mutate(repair_id=repair_id, request=request, response=response, payload=payload,
                   idempotency_key=idempotency_key, operation="diagnosis", default_status=202,
                   db=db, user_id=user_id, function=service.queue_diagnosis, after_commit=dispatch)

@router.post("/{repair_id}/candidates", status_code=201)
def create_candidate(repair_id: UUID, payload: schema.CreateCandidateRequest, request: Request, response: Response,
                     idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
                     db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return _mutate(repair_id=repair_id, request=request, response=response, payload=payload,
                   idempotency_key=idempotency_key, operation="candidate", default_status=201,
                   db=db, user_id=user_id, function=service.create_candidate)


@router.post("/{repair_id}/validations", status_code=202)
def create_validation(repair_id: UUID, payload: schema.CreateValidationRequest, request: Request, response: Response,
                      idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
                      db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    result = _mutate(repair_id=repair_id, request=request, response=response, payload=payload,
                     idempotency_key=idempotency_key, operation="validation", default_status=202,
                     db=db, user_id=user_id, function=service.start_validation)
    validation_row = service.get_validation(service.get_owned_repair(db, repair_id, user_id), UUID(result["validation_id"]), db)
    if (
        settings.run_execution_mode == "inline"
        and result.get("job_id")
        and service.validation_result(db, validation_row, user_id).get("status") in {"pending", "queued", "running"}
    ):
        schedule_task(service.dispatch_validation(UUID(result["job_id"])))
    return result


@router.get("/{repair_id}/validations/{validation_id}")
def get_validation(repair_id: UUID, validation_id: UUID, response: Response,
                   db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    repair = service.get_owned_repair(db, repair_id, user_id)
    validation = service.get_validation(repair, validation_id, db)
    result = service.validation_result(db, validation, user_id)
    service.synchronize_validation_state(db, repair, result)
    response.headers["ETag"] = service.repair_etag(repair)
    return service.serialize_validation(validation, result)


@router.post("/{repair_id}/cancel")
async def cancel(repair_id: UUID, payload: schema.CancelRepairRequest, request: Request, response: Response,
                 idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
                 db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    repair = service.get_owned_repair(db, repair_id, user_id)
    key = idempotency_key or ""
    receipt = service.idempotency_replay(db, user_id=user_id, operation="cancel", key=key, payload=payload.model_dump(mode="json"))
    if receipt:
        response.status_code = receipt.http_status
        response.headers["ETag"] = request.headers.get("if-match", service.repair_etag(repair))
        return receipt.result_resource_ids_json["response"]
    service.require_precondition(repair, request.headers.get("if-match"))
    body = await service.cancel_repair(db=db, repair=repair, user_id=user_id, payload=payload, key=key)
    response.status_code = 202
    response.headers["ETag"] = service.repair_etag(repair)
    return body


@router.post("/{repair_id}/rebase")
def rebase(repair_id: UUID, payload: schema.RebaseRepairRequest, request: Request, response: Response,
           idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
           db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return _mutate(repair_id=repair_id, request=request, response=response, payload=payload,
                   idempotency_key=idempotency_key, operation="rebase", default_status=200,
                   db=db, user_id=user_id, function=service.rebase_repair)


@router.post("/{repair_id}/adopt")
def adopt(repair_id: UUID, payload: schema.AdoptRepairRequest, request: Request, response: Response,
          idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
          db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    return _mutate(repair_id=repair_id, request=request, response=response, payload=payload,
                   idempotency_key=idempotency_key, operation="adopt", default_status=200,
                   db=db, user_id=user_id, function=service.adopt_candidate)
