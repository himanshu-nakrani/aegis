"""Content-free idempotency receipts for explicit repair mutations."""

from uuid import UUID

from fastapi import HTTPException
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.db.models import RunRepairMutationReceipt
from app.services.draft_graph import graph_hash


def reserve(
    db: Session, *, owner_id: UUID, operation: str, key: str | None,
    payload: dict, repair_id: UUID | None = None,
) -> RunRepairMutationReceipt | None:
    if key is None:
        return None
    scope_hash = graph_hash({
        "owner_id": str(owner_id), "operation": operation,
        "repair_id": str(repair_id) if repair_id else None, "key": key,
    })
    payload_hash = graph_hash(payload)
    insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
    db.execute(insert(RunRepairMutationReceipt).values(
        scope_hash=scope_hash, payload_hash=payload_hash,
    ).on_conflict_do_nothing())
    receipt = db.get(RunRepairMutationReceipt, scope_hash)
    if receipt.payload_hash != payload_hash:
        raise HTTPException(409, {"code": "idempotency_conflict"})
    return receipt
