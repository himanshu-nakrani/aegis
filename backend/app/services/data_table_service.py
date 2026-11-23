"""Durable keyed rows shared by the Tables API and workflow data nodes."""

from __future__ import annotations

import json
import math
from typing import Any
from uuid import UUID

from sqlalchemy import String, cast, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db import models
from app.db.data_table_models import DataTable, DataTableRow

MAX_FILTER_FIELDS = 20
MAX_FILTER_VALUE_LENGTH = 1000
MAX_ROW_JSON_BYTES = 256 * 1024


class DataTableError(Exception):
    """Base error safe to present to API clients or workflow authors."""


class DataTableNotFound(DataTableError):
    pass


class DataTableConflict(DataTableError):
    pass


class DataTableValidationError(DataTableError):
    pass


def _json_object(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise DataTableValidationError("Row data must be a JSON object")
    for key in value:
        if not isinstance(key, str) or not key:
            raise DataTableValidationError("Row field names must be non-empty strings")
    try:
        encoded = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise DataTableValidationError("Row data must contain finite JSON values") from exc
    if len(encoded) > MAX_ROW_JSON_BYTES:
        raise DataTableValidationError(
            f"Row data exceeds the {MAX_ROW_JSON_BYTES:,} byte limit"
        )
    return value


def _key(value: Any) -> str:
    key = str(value if value is not None else "")
    if not key.strip():
        raise DataTableValidationError("Row key must not be blank")
    if len(key) > 256:
        raise DataTableValidationError("Row key exceeds the 256 character limit")
    return key


def owned_table(db: Session, table_id: UUID, user_id: UUID) -> DataTable:
    table = (
        db.query(DataTable)
        .join(models.Workflow, models.Workflow.id == DataTable.workflow_id)
        .filter(
            DataTable.id == table_id,
            DataTable.user_id == user_id,
            models.Workflow.user_id == user_id,
        )
        .first()
    )
    if table is None:
        raise DataTableNotFound("Table not found")
    return table


def table_for_workflow(
    db: Session,
    reference: str,
    workflow_id: UUID,
    user_id: UUID,
) -> DataTable:
    """Resolve a graph node's table by immutable id or exact workflow-local name."""
    reference = reference.strip()
    if not reference:
        raise DataTableValidationError("Table id or name is required")
    query = (
        db.query(DataTable)
        .join(models.Workflow, models.Workflow.id == DataTable.workflow_id)
        .filter(
            DataTable.workflow_id == workflow_id,
            DataTable.user_id == user_id,
            models.Workflow.id == workflow_id,
            models.Workflow.user_id == user_id,
        )
    )
    try:
        query = query.filter(DataTable.id == UUID(reference))
    except ValueError:
        query = query.filter(DataTable.name == reference)
    table = query.first()
    if table is None:
        raise DataTableNotFound(f"Table '{reference}' not found for this workflow")
    return table


def create_table(
    db: Session,
    *,
    workflow_id: UUID,
    user_id: UUID,
    name: str,
    description: str | None,
) -> DataTable:
    name = name.strip()
    if not name or len(name) > 128:
        raise DataTableValidationError("Table name must contain 1–128 characters")
    workflow = (
        db.query(models.Workflow)
        .filter(models.Workflow.id == workflow_id, models.Workflow.user_id == user_id)
        .first()
    )
    if workflow is None:
        raise DataTableNotFound("Workflow not found")
    table = DataTable(
        workflow_id=workflow_id,
        user_id=user_id,
        name=name,
        description=description,
    )
    db.add(table)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise DataTableConflict("A table with this name already exists for the workflow") from exc
    db.refresh(table)
    return table


def update_table(
    db: Session,
    table: DataTable,
    *,
    name: str | None = None,
    description: str | None = None,
    description_set: bool = False,
) -> DataTable:
    if name is not None:
        name = name.strip()
        if not name or len(name) > 128:
            raise DataTableValidationError("Table name must contain 1–128 characters")
        table.name = name
    if description_set:
        table.description = description
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise DataTableConflict("A table with this name already exists for the workflow") from exc
    db.refresh(table)
    return table


def list_tables(
    db: Session,
    *,
    user_id: UUID,
    workflow_id: UUID | None = None,
    search: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[tuple[DataTable, str, int]], int]:
    counts = (
        db.query(DataTableRow.table_id, func.count(DataTableRow.id).label("row_count"))
        .group_by(DataTableRow.table_id)
        .subquery()
    )
    query = (
        db.query(DataTable, models.Workflow.name.label("workflow_name"), func.coalesce(counts.c.row_count, 0))
        .join(models.Workflow, models.Workflow.id == DataTable.workflow_id)
        .outerjoin(counts, counts.c.table_id == DataTable.id)
        .filter(DataTable.user_id == user_id, models.Workflow.user_id == user_id)
    )
    if workflow_id is not None:
        query = query.filter(DataTable.workflow_id == workflow_id)
    if search and search.strip():
        needle = f"%{search.strip()}%"
        query = query.filter(
            or_(DataTable.name.ilike(needle), DataTable.description.ilike(needle))
        )
    total = query.order_by(None).count()
    rows = (
        query.order_by(DataTable.updated_at.desc(), DataTable.id)
        .offset(offset)
        .limit(limit)
        .all()
    )
    return [(row[0], row[1], int(row[2])) for row in rows], total


def table_summary(table: DataTable, db: Session) -> tuple[str, int]:
    workflow_name = (
        db.query(models.Workflow.name)
        .filter(models.Workflow.id == table.workflow_id)
        .scalar()
        or ""
    )
    count = db.query(func.count(DataTableRow.id)).filter(DataTableRow.table_id == table.id).scalar()
    return workflow_name, int(count or 0)


def row_out(row: DataTableRow) -> dict[str, Any]:
    return {
        "id": row.id,
        "table_id": row.table_id,
        "key": row.key,
        "data": row.data_json,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }


def get_row(db: Session, table_id: UUID, key: Any) -> DataTableRow | None:
    return (
        db.query(DataTableRow)
        .filter(DataTableRow.table_id == table_id, DataTableRow.key == _key(key))
        .first()
    )


def get_owned_row(db: Session, table: DataTable, row_id: UUID) -> DataTableRow:
    row = (
        db.query(DataTableRow)
        .filter(DataTableRow.id == row_id, DataTableRow.table_id == table.id)
        .first()
    )
    if row is None:
        raise DataTableNotFound("Table row not found")
    return row


def list_rows(
    db: Session,
    table: DataTable,
    *,
    key: str | None = None,
    search: str | None = None,
    filters: dict[str, Any] | None = None,
    limit: int = 100,
    offset: int = 0,
) -> tuple[list[DataTableRow], int]:
    query = db.query(DataTableRow).filter(DataTableRow.table_id == table.id)
    if key is not None:
        query = query.filter(DataTableRow.key == _key(key))
    if search and search.strip():
        needle = f"%{search.strip()}%"
        query = query.filter(
            or_(
                DataTableRow.key.ilike(needle),
                cast(DataTableRow.data_json, String).ilike(needle),
            )
        )
    filters = filters or {}
    if len(filters) > MAX_FILTER_FIELDS:
        raise DataTableValidationError(f"At most {MAX_FILTER_FIELDS} field filters are allowed")
    for field, expected in filters.items():
        if not field or len(field) > 128:
            raise DataTableValidationError("Filter field names must contain 1–128 characters")
        if not isinstance(expected, (str, int, float, bool)) and expected is not None:
            raise DataTableValidationError("Filter values must be JSON scalars")
        if isinstance(expected, float) and not math.isfinite(expected):
            raise DataTableValidationError("Filter numeric value must be finite")
        if expected is None:
            query = query.filter(DataTableRow.data_json[field].is_null())
        else:
            text = str(expected).lower() if isinstance(expected, bool) else str(expected)
            if len(text) > MAX_FILTER_VALUE_LENGTH:
                raise DataTableValidationError("Filter value exceeds the 1000 character limit")
            query = query.filter(DataTableRow.data_json[field] == expected)
    total = query.order_by(None).count()
    rows = (
        query.order_by(DataTableRow.updated_at.desc(), DataTableRow.id)
        .offset(offset)
        .limit(limit)
        .all()
    )
    return rows, total


def upsert_row(
    db: Session,
    table: DataTable,
    *,
    key: Any,
    data: dict[str, Any],
    merge: bool = False,
) -> tuple[DataTableRow, bool]:
    """Create or update one keyed row; the result includes ``created``."""
    key = _key(key)
    data = _json_object(data)
    # Lock the parent row first: SQLAlchemy's SELECT FOR UPDATE is a no-op on
    # SQLite, so a real SQLite update on the parent also serializes writers.
    # Postgres locks the parent for the duration of this transaction.
    locked_table = (
        db.execute(select(DataTable).where(DataTable.id == table.id).with_for_update())
        .scalar_one_or_none()
    )
    if locked_table is None:
        db.rollback()
        raise DataTableNotFound("Table not found")
    if db.bind is not None and db.bind.dialect.name == "sqlite":
        locked_table.description = locked_table.description
        db.flush()
    row = (
        db.query(DataTableRow)
        .filter(DataTableRow.table_id == table.id, DataTableRow.key == key)
        .with_for_update()
        .first()
    )
    created = row is None
    if row is not None:
        row.data_json = {**row.data_json, **data} if merge else data
    else:
        row = DataTableRow(table_id=table.id, key=key, data_json=data)
        db.add(row)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise DataTableConflict("Row key conflicts with an existing row") from exc
    db.refresh(row)
    return row, created


def create_row(db: Session, table: DataTable, *, key: Any, data: dict[str, Any]) -> DataTableRow:
    key = _key(key)
    data = _json_object(data)
    # Lock the parent as in upsert_row, then fail rather than overwrite if the
    # key appeared while this create-only request waited for the lock.
    locked_table = (
        db.execute(select(DataTable).where(DataTable.id == table.id).with_for_update())
        .scalar_one_or_none()
    )
    if locked_table is None:
        db.rollback()
        raise DataTableNotFound("Table not found")
    if db.bind is not None and db.bind.dialect.name == "sqlite":
        locked_table.description = locked_table.description
        db.flush()
    if get_row(db, table.id, key) is not None:
        db.rollback()
        raise DataTableConflict("A row with this key already exists")
    row = DataTableRow(table_id=table.id, key=key, data_json=data)
    db.add(row)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise DataTableConflict("A row with this key already exists") from exc
    db.refresh(row)
    return row


def update_row(
    db: Session,
    row: DataTableRow,
    *,
    data: dict[str, Any],
    merge: bool = False,
) -> DataTableRow:
    data = _json_object(data)
    row.data_json = {**row.data_json, **data} if merge else data
    db.commit()
    db.refresh(row)
    return row


def delete_row(db: Session, row: DataTableRow) -> None:
    db.delete(row)
    db.commit()


def delete_row_by_key(db: Session, table: DataTable, *, key: Any) -> bool:
    row = get_row(db, table.id, key)
    if row is None:
        db.rollback()
        return False
    db.delete(row)
    db.commit()
    return True
