"""Durable workflow tables: owner-scoped CRUD, filtering, and pagination."""

import app.schemas.data_table as data_table_schemas

import json
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.db.database import get_db
from app.schemas.data_table import (
    DataTableCreate,
    DataTableDeleteResponse,
    DataTableDetail,
    DataTableListResponse,
    DataTableRowCreate,
    DataTableRowListResponse,
    DataTableRowLookup,
    DataTableRowLookupResponse,
    DataTableRowOut,
    DataTableRowUpdate,
    DataTableRowUpsert,
    DataTableSummary,
    DataTableUpdate,
)
from app.services.data_table_service import (
    DataTableConflict,
    DataTableError,
    DataTableNotFound,
    create_row,
    create_table,
    delete_row,
    delete_row_by_key,
    get_owned_row,
    get_row,
    list_rows,
    list_tables,
    owned_table,
    row_out,
    table_summary,
    update_row,
    update_table,
    upsert_row,
)

router = APIRouter(prefix="/api/data-tables", tags=["data tables"])


def _http_error(exc: DataTableError) -> HTTPException:
    if isinstance(exc, DataTableNotFound):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, DataTableConflict):
        return HTTPException(status_code=409, detail=str(exc))
    return HTTPException(status_code=422, detail=str(exc))


def _summary(row, name: str, count: int) -> DataTableSummary:
    return DataTableSummary(
        id=row.id,
        workflow_id=row.workflow_id,
        workflow_name=name,
        name=row.name,
        description=row.description,
        row_count=count,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _detail(db: Session, table) -> DataTableDetail:
    name, count = table_summary(table, db)
    return DataTableDetail(**_summary(table, name, count).model_dump())


def _parse_filters(filters: str | None) -> dict[str, Any]:
    if not filters:
        return {}
    try:
        parsed = json.loads(filters)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=422, detail="filters must be a JSON object") from exc
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=422, detail="filters must be a JSON object")
    return parsed


def data_table_error_handler(_request: Request, exc: DataTableError) -> JSONResponse:
    error = _http_error(exc)
    return JSONResponse(status_code=error.status_code, content={"detail": error.detail})


@router.get("", response_model=DataTableListResponse)
def list_data_tables(
    workflow_id: UUID | None = None,
    search: str | None = Query(default=None, max_length=200),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    rows, total = list_tables(
        db,
        user_id=user_id,
        workflow_id=workflow_id,
        search=search,
        limit=limit,
        offset=offset,
    )
    return DataTableListResponse(
        items=[_summary(row, name, count) for row, name, count in rows],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.post("", response_model=DataTableDetail, status_code=status.HTTP_201_CREATED)
def create_data_table(
    payload: DataTableCreate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = create_table(
        db,
        workflow_id=payload.workflow_id,
        user_id=user_id,
        name=payload.name,
        description=payload.description,
    )
    return _detail(db, table)


@router.get("/{table_id}", response_model=DataTableDetail)
def get_data_table(
    table_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return _detail(db, owned_table(db, table_id, user_id))


@router.patch("/{table_id}", response_model=DataTableDetail)
def update_data_table(
    table_id: UUID,
    payload: DataTableUpdate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    values = payload.model_dump(exclude_unset=True)
    update_table(
        db,
        table,
        name=values.get("name"),
        description=values.get("description"),
        description_set="description" in values,
    )
    return _detail(db, table)


@router.delete("/{table_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_data_table(
    table_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    db.delete(table)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{table_id}/rows", response_model=DataTableRowListResponse)
def list_data_table_rows(
    table_id: UUID,
    key: str | None = Query(default=None, max_length=256),
    search: str | None = Query(default=None, max_length=200),
    filters: str | None = Query(default=None, max_length=4000),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    rows, total = list_rows(
        db,
        table,
        key=key,
        search=search,
        filters=_parse_filters(filters),
        limit=limit,
        offset=offset,
    )
    return DataTableRowListResponse(
        items=[DataTableRowOut(**row_out(row)) for row in rows],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.post("/{table_id}/rows", response_model=DataTableRowOut, status_code=status.HTTP_201_CREATED)
def create_data_table_row(
    table_id: UUID,
    payload: DataTableRowCreate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    row = create_row(db, table, key=payload.key, data=payload.data)
    return DataTableRowOut(**row_out(row))


@router.put("/{table_id}/rows", response_model=DataTableRowOut)
def upsert_data_table_row(
    table_id: UUID,
    payload: DataTableRowUpsert,
    response: Response,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    row, created = upsert_row(db, table, key=payload.key, data=payload.data)
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return DataTableRowOut(**row_out(row))


@router.post("/{table_id}/rows/lookup", response_model=DataTableRowOut | DataTableRowLookupResponse)
def lookup_data_table_row(
    table_id: UUID,
    payload: DataTableRowLookup,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    row = get_row(db, table.id, payload.key)
    if row is None:
        return DataTableRowLookupResponse(found=False)
    return DataTableRowOut(**row_out(row))


@router.delete("/{table_id}/rows/lookup", response_model=DataTableDeleteResponse)
def delete_data_table_row_by_key(
    table_id: UUID,
    payload: DataTableRowLookup,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    return DataTableDeleteResponse(deleted=delete_row_by_key(db, table, key=payload.key))


@router.get("/{table_id}/rows/{row_id}", response_model=DataTableRowOut)
def get_data_table_row(
    table_id: UUID,
    row_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    return DataTableRowOut(**row_out(get_owned_row(db, table, row_id)))


@router.patch("/{table_id}/rows/{row_id}", response_model=DataTableRowOut)
def update_data_table_row(
    table_id: UUID,
    row_id: UUID,
    payload: DataTableRowUpdate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    row = get_owned_row(db, table, row_id)
    update_row(db, row, data=payload.data)
    return DataTableRowOut(**row_out(row))


@router.delete("/{table_id}/rows/{row_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_data_table_row(
    table_id: UUID,
    row_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    table = owned_table(db, table_id, user_id)
    row = get_owned_row(db, table, row_id)
    delete_row(db, row)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
