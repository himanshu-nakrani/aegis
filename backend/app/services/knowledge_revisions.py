"""Immutable knowledge revisions, connector staging, and fail-closed reads.

Manual library/workflow chunks and connector versions share one sealing path.
Owner rows hold the active pointer and generations; document versions own their
``KnowledgeDocument`` chunks. A sealed revision is the only set ``kb_retrieve``
may read once a scope has one.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db import models
from app.db.database import SessionLocal
from app.services.documents import chunk_by_strategy
from app.services.embeddings import _hashing_vector
from app.services.knowledge_library import (
    _citation,
    _rerank,
    _retrieve,
    _rewrite_query,
    _source_processing_from_mime,
)
from app.services.retrieval import (
    MAX_LIBRARY_CHUNKS,
    RETRIEVAL_METHODS,
    apply_min_score,
    merge_kb_settings,
    normalize_tags,
)

EMBEDDING_PROFILE = {"name": "local_hashing_v1", "dimensions": 768}
LOCAL_PROFILE = {"family": "local_hashing_v1", "dim": 768}
LEGACY_PROFILE = {"family": "legacy_unknown"}
PARSER_VERSION = "documents_v1"
CHUNKER_VERSION = "retrieval_v1"


class KnowledgeAccessDenied(Exception):
    def __init__(self, reason: str = "knowledge_access_denied", *, status_code: int = 409):
        self.reason = reason
        self.status_code = status_code
        super().__init__(reason)


class RevisionError(HTTPException):
    def __init__(self, status_code: int, code: str, message: str, *, retryable: bool = False):
        super().__init__(status_code=status_code, detail={
            "code": code, "message": message, "retryable": retryable,
            "job_id": None, "retry_at": None,
        })
        self.code = code


@dataclass(frozen=True)
class AccessStamp:
    scope_kind: str
    scope_id: str
    revision_id: str
    access_generation: int
    valid_until: datetime | None


@dataclass(frozen=True)
class OwnerPointer:
    """Read view over the canonical KnowledgeBase/Workflow pointer columns."""

    active_revision_id: UUID | None
    activation_generation: int
    access_generation: int


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime | None) -> datetime | None:
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _sha(payload: object) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def canonical_hash(value: Any) -> str:
    return _sha(value)


def _profile_hash(profile: dict) -> str:
    return _sha(profile)


async def execute_knowledge_job(job_id: UUID, *, lease_token: UUID) -> dict[str, Any]:
    """Run connector/advisory jobs through the shared lease-owned dispatcher."""
    from sqlalchemy import update

    with SessionLocal() as db:
        job = db.get(models.BackgroundJob, job_id)
        if job is None or job.lease_token != lease_token or job.status != "running":
            raise RuntimeError("Knowledge job lease lost")
        job_type = job.job_type

    def fenced_adapter() -> dict[str, Any]:
        from app.services.knowledge_sources import dispatch_source_sync

        with SessionLocal() as db:
            fenced = db.execute(update(models.BackgroundJob).where(
                models.BackgroundJob.id == job_id,
                models.BackgroundJob.lease_token == lease_token,
                models.BackgroundJob.status == "running",
                models.BackgroundJob.cancel_requested_at.is_(None),
            ).values(heartbeat_at=utcnow(), lease_expires_at=utcnow() + timedelta(seconds=60))).rowcount
            db.commit()
            if fenced != 1:
                raise RuntimeError("Knowledge job lease lost")
        return dispatch_source_sync(job_id, lease_token=lease_token)

    if job_type == "knowledge_source_sync":
        return await asyncio.to_thread(fenced_adapter)
    raise ValueError(f"Knowledge job handler is unavailable: {job_type}")


async def dispatch_due_sources() -> None:
    """Atomically claim due source schedules before dispatching their jobs."""
    from sqlalchemy import update

    def claim_due() -> list[UUID]:
        now = utcnow()
        jobs: list[UUID] = []
        with SessionLocal() as db:
            sources = db.query(models.KnowledgeSource).filter(
                models.KnowledgeSource.paused.is_(False),
                models.KnowledgeSource.status.notin_(("disconnected", "disconnecting", "syncing")),
                models.KnowledgeSource.access_status == "allowed",
                models.KnowledgeSource.active_job_id.is_(None),
                or_(models.KnowledgeSource.next_sync_at <= now, models.KnowledgeSource.next_access_check_at <= now),
            ).limit(100).all()
            for source in sources:
                claimed_at = source.next_sync_at
                source_id = source.id
                claimed = db.execute(update(models.KnowledgeSource).where(
                    models.KnowledgeSource.id == source_id,
                    models.KnowledgeSource.active_job_id.is_(None),
                    models.KnowledgeSource.paused.is_(False),
                    models.KnowledgeSource.next_sync_at.is_not(None),
                    models.KnowledgeSource.next_sync_at <= now,
                ).values(active_job_id=source.id)).rowcount
                if claimed != 1:
                    continue
                db.flush()
                connection = db.query(models.KnowledgeConnection).filter(
                    models.KnowledgeConnection.id == source.connection_id,
                    models.KnowledgeConnection.user_id == source.user_id,
                ).first()
                if connection is None or connection.status != "connected":
                    source.active_job_id = None
                    continue
                source.active_job_id = None
                from app.services.knowledge_sources import _enqueue_sync
                state, _ = _enqueue_sync(
                    db, source, connection, mode="incremental", idempotency_key=None,
                    request_hash=canonical_hash({"automatic": True, "due": str(claimed_at)}),
                )
                jobs.append(state.job_id)
            db.commit()
        return jobs

    for job_id in await asyncio.to_thread(claim_due):
        from app.services.job_queue import dispatch_job
        await dispatch_job(job_id)


def _scope_values(*, knowledge_base_id: UUID | None, workflow_id: UUID | None) -> dict[str, UUID | None]:
    if (knowledge_base_id is None) == (workflow_id is None):
        raise ValueError("Exactly one knowledge revision scope is required")
    return {"knowledge_base_id": knowledge_base_id, "workflow_id": workflow_id}


def _scope_filter(model, *, knowledge_base_id: UUID | None, workflow_id: UUID | None):
    if knowledge_base_id is not None:
        return model.knowledge_base_id == knowledge_base_id
    return model.workflow_id == workflow_id


def _owner_row(
    db: Session,
    *,
    user_id: UUID | None = None,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
):
    scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    model = models.KnowledgeBase if knowledge_base_id is not None else models.Workflow
    scope_id = knowledge_base_id or workflow_id
    query = db.query(model).filter(model.id == scope_id)
    if user_id is not None:
        query = query.filter(model.user_id == user_id)
    return query.first()


def _pointer_from_owner(row, *, knowledge_base_id: UUID | None) -> OwnerPointer:
    if knowledge_base_id is not None:
        return OwnerPointer(
            active_revision_id=row.active_revision_id,
            activation_generation=int(row.activation_generation or 0),
            access_generation=int(row.access_generation or 0),
        )
    return OwnerPointer(
        active_revision_id=row.active_knowledge_revision_id,
        activation_generation=int(row.knowledge_activation_generation or 0),
        access_generation=int(row.knowledge_access_generation or 0),
    )


def _read_pointer(
    db: Session,
    *,
    user_id: UUID | None = None,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
) -> OwnerPointer | None:
    row = _owner_row(
        db, user_id=user_id, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id,
    )
    if row is None:
        return None
    return _pointer_from_owner(row, knowledge_base_id=knowledge_base_id)


def get_pointer(
    db: Session, user_id: UUID, *, knowledge_base_id: UUID | None = None, workflow_id: UUID | None = None,
) -> OwnerPointer | None:
    """Compatibility read view; no independent pointer row is read or written."""
    return _read_pointer(
        db, user_id=user_id, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id,
    )


def _active_revision(
    db: Session, *, knowledge_base_id: UUID | None, workflow_id: UUID | None,
) -> models.KnowledgeRevision | None:
    pointer = _read_pointer(
        db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id,
    )
    if pointer is None or pointer.active_revision_id is None:
        return None
    return db.get(models.KnowledgeRevision, pointer.active_revision_id)


def resolve_active_revision(
    db: Session, user_id: UUID, *, knowledge_base_id: UUID | None = None, workflow_id: UUID | None = None,
) -> dict[str, Any]:
    scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    pointer = _read_pointer(db, user_id=user_id, **scope)
    revision = None
    if pointer is not None and pointer.active_revision_id is not None:
        revision = db.query(models.KnowledgeRevision).filter(
            models.KnowledgeRevision.id == pointer.active_revision_id,
            models.KnowledgeRevision.user_id == user_id,
            models.KnowledgeRevision.sealed_at.is_not(None),
            _scope_filter(models.KnowledgeRevision, **scope),
        ).first()
    if revision is None:
        raise RevisionError(404, "knowledge_revision_not_found", "No sealed revision is active for this knowledge scope")
    scope_id = knowledge_base_id or workflow_id
    return {
        "revision_id": str(revision.id),
        "content_hash": revision.content_hash,
        "settings_hash": canonical_hash(revision.settings_json),
        "access_generation": pointer.access_generation,
        "scope_kind": "knowledge_base" if knowledge_base_id else "workflow",
        "scope_id": str(scope_id),
    }


def _denied(
    db: Session,
    user_id: UUID,
    version: models.KnowledgeDocumentVersion,
    document: models.KnowledgeSourceDocument,
) -> str | None:
    if document.availability != "available":
        return document.denial_reason or "knowledge_revision_revoked"
    source = None
    if version.source_id:
        source = db.query(models.KnowledgeSource).filter(
            models.KnowledgeSource.id == version.source_id,
            models.KnowledgeSource.user_id == user_id,
        ).first()
        if source is None or source.status in {"disconnecting", "disconnected"} or source.access_status != "allowed":
            return "knowledge_revision_revoked"
    denials = db.query(models.KnowledgeAccessDenial).filter(
        models.KnowledgeAccessDenial.user_id == user_id,
        _scope_filter(
            models.KnowledgeAccessDenial,
            knowledge_base_id=version.knowledge_base_id,
            workflow_id=version.workflow_id,
        ),
    ).all()
    for denial in denials:
        if denial.source_document_id == document.id:
            document_denied = (
                denial.through_document_epoch == 0
                or version.document_access_epoch <= denial.through_document_epoch
            )
            source_advanced = source is None or version.source_access_epoch < source.access_epoch
            if document_denied and (denial.through_document_epoch == 0 or source_advanced):
                return denial.reason
        if (
            denial.source_id is not None
            and version.source_id == denial.source_id
            and version.source_access_epoch <= denial.through_source_epoch
        ):
            return denial.reason
    if source:
        if source.access_epoch != version.source_access_epoch or document.current_access_epoch > version.document_access_epoch:
            return "knowledge_access_unverified"
        receipt = _aware(document.access_valid_until)
        if receipt is None or receipt <= utcnow():
            return "knowledge_access_unverified"
    return None


def _assert_revision_allowed(db: Session, user_id: UUID, revision_id: UUID) -> AccessStamp:
    revision = db.query(models.KnowledgeRevision).filter(
        models.KnowledgeRevision.id == revision_id,
        models.KnowledgeRevision.user_id == user_id,
        models.KnowledgeRevision.sealed_at.is_not(None),
    ).first()
    if revision is None:
        raise RevisionError(404, "knowledge_revision_not_found", "Knowledge revision was not found")
    members = db.query(models.KnowledgeRevisionMember).filter(
        models.KnowledgeRevisionMember.revision_id == revision.id,
    ).all()
    versions = {
        row.id: row for row in db.query(models.KnowledgeDocumentVersion).filter(
            models.KnowledgeDocumentVersion.id.in_([m.document_version_id for m in members]),
            models.KnowledgeDocumentVersion.user_id == user_id,
        ).all()
    } if members else {}
    documents = {
        row.id: row for row in db.query(models.KnowledgeSourceDocument).filter(
            models.KnowledgeSourceDocument.id.in_([m.source_document_id for m in members]),
            models.KnowledgeSourceDocument.user_id == user_id,
        ).all()
    } if members else {}
    expiry: datetime | None = None
    for member in members:
        version = versions.get(member.document_version_id)
        document = documents.get(member.source_document_id)
        if version is None or document is None:
            raise RevisionError(409, "knowledge_revision_revoked", "The knowledge revision is incomplete")
        denial = _denied(db, user_id, version, document)
        if denial == "knowledge_access_unverified":
            raise RevisionError(
                503, denial,
                "Provider permissions must be refreshed before this revision can be read",
                retryable=True,
            )
        if denial:
            raise RevisionError(409, "knowledge_revision_revoked", "This revision contains denied knowledge")
        receipt = _aware(document.access_valid_until)
        if version.source_id and receipt is not None:
            expiry = min(expiry, receipt) if expiry else receipt
    pointer = _read_pointer(
        db,
        user_id=user_id,
        knowledge_base_id=revision.knowledge_base_id,
        workflow_id=revision.workflow_id,
    )
    scope_kind = "knowledge_base" if revision.knowledge_base_id else "workflow"
    scope_id = revision.knowledge_base_id or revision.workflow_id
    return AccessStamp(
        scope_kind=scope_kind,
        scope_id=str(scope_id),
        revision_id=str(revision.id),
        access_generation=pointer.access_generation if pointer else 0,
        valid_until=expiry,
    )


def assert_revision_allowed(
    db: Session,
    user_id: UUID | None = None,
    revision_id: UUID | None = None,
    *,
    knowledge_base_id: UUID | None = None,
    workflow_id: UUID | None = None,
) -> AccessStamp:
    """Support owner-checked local calls and scope-checked remote callers.

    Local callers pass ``user_id`` positionally and receive structured
    ``RevisionError`` failures plus an ``AccessStamp``. Remote repair callers
    omit ``user_id`` and receive ``KnowledgeAccessDenied`` on access loss.
    """
    if user_id is not None:
        if revision_id is None:
            raise TypeError("revision_id is required")
        return _assert_revision_allowed(db, user_id, revision_id)
    if revision_id is None:
        raise TypeError("revision_id is required")
    revision = db.get(models.KnowledgeRevision, revision_id)
    if revision is None or revision.sealed_at is None:
        raise KnowledgeAccessDenied("knowledge_revision_not_found", status_code=404)
    if knowledge_base_id is not None or workflow_id is not None:
        scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
        if (
            revision.knowledge_base_id != scope["knowledge_base_id"]
            or revision.workflow_id != scope["workflow_id"]
        ):
            raise KnowledgeAccessDenied("knowledge_revision_scope_mismatch")
    try:
        return _assert_revision_allowed(db, revision.user_id, revision.id)
    except RevisionError as exc:
        reason = "knowledge_access_denied" if exc.code == "knowledge_revision_revoked" else exc.code
        raise KnowledgeAccessDenied(reason, status_code=exc.status_code) from exc


def assert_allowed(
    db: Session, *, knowledge_base_id: UUID | None = None, workflow_id: UUID | None = None,
) -> models.KnowledgeRevision | None:
    revision = _active_revision(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    if revision is None:
        return None
    assert_revision_allowed(
        db, revision_id=revision.id, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id,
    )
    return revision


def revision_chunk_ids(
    db: Session, *, knowledge_base_id: UUID | None = None, workflow_id: UUID | None = None,
) -> set[UUID]:
    """Return visible editable ids before sealing, then active version-owned ids.

    Connector-staged versions are deliberately excluded until activation. All
    callers already apply the returned set as their canonical visibility filter.
    """
    revision = _active_revision(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    if revision is None:
        rows = db.query(models.KnowledgeDocument.id).filter(
            models.KnowledgeDocument.document_version_id.is_(None),
            _scope_filter(
                models.KnowledgeDocument,
                knowledge_base_id=knowledge_base_id,
                workflow_id=workflow_id,
            ),
        ).all()
        return {row[0] for row in rows}
    assert_allowed(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    version_ids = [
        row.document_version_id
        for row in db.query(models.KnowledgeRevisionMember.document_version_id)
        .filter(models.KnowledgeRevisionMember.revision_id == revision.id)
        .all()
    ]
    if not version_ids:
        return set()
    ids = db.query(models.KnowledgeDocument.id).filter(
        models.KnowledgeDocument.document_version_id.in_(version_ids),
    ).all()
    return {row[0] for row in ids}


def _bump_access(
    db: Session,
    user_id: UUID,
    *,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
) -> None:
    owner = _owner_row(
        db, user_id=user_id, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id,
    )
    if owner is None:
        raise RevisionError(404, "knowledge_scope_not_found", "Knowledge scope was not found")
    if knowledge_base_id is not None:
        owner.access_generation = int(owner.access_generation or 0) + 1
    else:
        owner.knowledge_access_generation = int(owner.knowledge_access_generation or 0) + 1


def deny_document(
    db: Session,
    user_id: UUID,
    source_document_id: UUID,
    reason: str,
    *,
    knowledge_base_id: UUID | None = None,
    workflow_id: UUID | None = None,
) -> models.KnowledgeSourceDocument:
    """Deny one logical document and advance its owner's access generation."""
    scope = None
    if knowledge_base_id is not None or workflow_id is not None:
        scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    query = db.query(models.KnowledgeSourceDocument).filter(
        models.KnowledgeSourceDocument.id == source_document_id,
        models.KnowledgeSourceDocument.user_id == user_id,
    )
    if scope is not None:
        query = query.filter(_scope_filter(models.KnowledgeSourceDocument, **scope))
    document = query.first()
    if document is None:
        raise RevisionError(404, "knowledge_document_not_found", "Knowledge document was not found")
    document.availability = "denied"
    document.denied_through_epoch = max(document.denied_through_epoch, document.current_access_epoch)
    document.denial_reason = reason
    document.denied_at = utcnow()
    document.access_valid_until = utcnow()
    db.add(models.KnowledgeAccessDenial(
        user_id=user_id,
        knowledge_base_id=document.knowledge_base_id,
        workflow_id=document.workflow_id,
        source_document_id=document.id,
        through_source_epoch=0,
        through_document_epoch=document.denied_through_epoch,
        reason=reason,
    ))
    _bump_access(
        db,
        user_id,
        knowledge_base_id=document.knowledge_base_id,
        workflow_id=document.workflow_id,
    )
    db.flush()
    return document


def deny_source(db: Session, user_id: UUID, source_id: UUID, reason: str) -> int:
    """Deny a source by fanning its tombstone out to each logical document.

    ``source_document_id`` is non-null and identifies the denied revision
    member. A source with no logical documents needs no denial row: its status
    blocks future staging, and the owner generation still invalidates caches.
    """
    source = db.query(models.KnowledgeSource).filter(
        models.KnowledgeSource.id == source_id, models.KnowledgeSource.user_id == user_id,
    ).first()
    if source is None:
        raise RevisionError(404, "knowledge_source_not_found", "Knowledge source was not found")
    now = utcnow()
    source.access_status = "denied"
    source.last_error_code = reason
    source.last_error_at = now
    source.next_sync_at = None
    documents = db.query(models.KnowledgeSourceDocument).filter(
        models.KnowledgeSourceDocument.source_id == source.id,
        models.KnowledgeSourceDocument.user_id == user_id,
    ).all()
    for document in documents:
        document.availability = "denied"
        document.denied_through_epoch = max(document.denied_through_epoch, document.current_access_epoch)
        document.denial_reason = reason
        document.denied_at = now
        document.access_valid_until = now
        db.add(models.KnowledgeAccessDenial(
            user_id=user_id,
            knowledge_base_id=source.knowledge_base_id,
            workflow_id=None,
            source_id=source.id,
            source_document_id=document.id,
            through_source_epoch=source.access_epoch,
            through_document_epoch=document.denied_through_epoch,
            reason=reason,
        ))
    _bump_access(
        db, user_id, knowledge_base_id=source.knowledge_base_id, workflow_id=None,
    )
    db.flush()
    return len(documents)


def reauthorize_source(db: Session, user_id: UUID, source_id: UUID) -> models.KnowledgeSource:
    """Advance epochs and invalidate receipts; a provider refresh must restage content."""
    source = db.query(models.KnowledgeSource).filter(
        models.KnowledgeSource.id == source_id, models.KnowledgeSource.user_id == user_id,
    ).first()
    if source is None:
        raise RevisionError(404, "knowledge_source_not_found", "Knowledge source was not found")
    db.flush()
    source.access_epoch += 1
    source.access_status = "allowed"
    # Preserve old tombstones; only a newly staged epoch may become eligible.
    for denial in db.query(models.KnowledgeAccessDenial).filter(
        models.KnowledgeAccessDenial.source_id == source.id,
    ).all():
        denial.through_source_epoch = source.access_epoch - 2
    for document in db.query(models.KnowledgeSourceDocument).filter(
        models.KnowledgeSourceDocument.source_id == source.id,
    ).all():
        document.current_access_epoch += 1
        document.availability = "available"
        document.denial_reason = None
        document.access_valid_until = utcnow() + timedelta(minutes=15)
    return source


def _scope_rows(db: Session, *, knowledge_base_id: UUID | None, workflow_id: UUID | None):
    query = db.query(models.KnowledgeDocument)
    if knowledge_base_id is not None:
        query = query.filter(models.KnowledgeDocument.knowledge_base_id == knowledge_base_id)
    else:
        query = query.filter(models.KnowledgeDocument.workflow_id == workflow_id)
    return query.order_by(
        models.KnowledgeDocument.source_document_id.asc(),
        models.KnowledgeDocument.chunk_index.asc(),
        models.KnowledgeDocument.created_at.asc(),
    ).all()


def _working_chunks(
    db: Session,
    *,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
    omit_source_ids: set[UUID] | None = None,
):
    """Return editable rows and retained active version-owned rows."""
    omitted = {str(item) for item in (omit_source_ids or set())}
    rows = [
        row
        for row in _scope_rows(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
        if str(row.source_document_id or row.id) not in omitted
    ]
    editable = [row for row in rows if row.document_version_id is None]
    current = _active_revision(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    if current is None:
        return editable
    version_ids = {
        row.document_version_id
        for row in db.query(models.KnowledgeRevisionMember.document_version_id)
        .filter(models.KnowledgeRevisionMember.revision_id == current.id)
        .all()
    }
    replaced = {row.source_document_id for row in editable if row.source_document_id is not None}
    live = [
        row
        for row in rows
        if row.document_version_id in version_ids and row.source_document_id not in replaced
    ]
    return editable + live


def _owner_id(db: Session, *, knowledge_base_id: UUID | None, workflow_id: UUID | None) -> UUID:
    if knowledge_base_id is not None:
        base = db.get(models.KnowledgeBase, knowledge_base_id)
        if base is None:
            raise ValueError("knowledge base not found")
        return base.user_id
    workflow = db.get(models.Workflow, workflow_id)
    if workflow is None:
        raise ValueError("workflow not found")
    return workflow.user_id


def lock_scope(db: Session, *, knowledge_base_id: UUID | None = None, workflow_id: UUID | None = None) -> None:
    """Lock one library or workflow before this transaction inserts knowledge rows."""
    if (knowledge_base_id is None) == (workflow_id is None):
        raise ValueError("lock_scope requires exactly one scope")
    if knowledge_base_id is not None:
        row = db.query(models.KnowledgeBase).filter(
            models.KnowledgeBase.id == knowledge_base_id,
        ).with_for_update().one()
    else:
        row = db.query(models.Workflow).filter(
            models.Workflow.id == workflow_id,
        ).with_for_update().one()
    db.refresh(row)


def _copy_version_chunks(
    db: Session,
    version: models.KnowledgeDocumentVersion,
    rows: list[models.KnowledgeDocument],
    profile_hash: str,
) -> None:
    """Canonical writer for immutable, version-owned KnowledgeDocument rows."""
    owned = [row for row in rows if row.document_version_id == version.id]
    if owned:
        for row in owned:
            is_new = row not in db
            row.chunk_hash = _sha(row.text)
            row.embedding_profile_hash = profile_hash
            if is_new:
                db.add(row)
                db.flush()
                if row.embedding is None:
                    from app.services.embeddings import apply_embedding
                    apply_embedding(row, db)
                else:
                    from app.services.vector_search import store_embedding_vector
                    store_embedding_vector(db, row.id, row.embedding)
        db.flush()
        return
    existing = db.query(models.KnowledgeDocument.id).filter(
        models.KnowledgeDocument.document_version_id == version.id,
    ).first()
    if existing is not None:
        return
    from app.services.embeddings import apply_embedding

    for row in rows:
        clone = models.KnowledgeDocument(
            workflow_id=row.workflow_id,
            knowledge_base_id=row.knowledge_base_id,
            tags_json=list(row.tags_json) if row.tags_json else None,
            source_url=row.source_url,
            title=row.title,
            text=row.text,
            embedding=list(row.embedding) if row.embedding else None,
            source_document_id=row.source_document_id,
            source_name=row.source_name,
            source_mime=row.source_mime,
            chunk_index=row.chunk_index,
            chunk_start=row.chunk_start,
            chunk_end=row.chunk_end,
            document_version_id=version.id,
            chunk_hash=_sha(row.text),
            embedding_profile_hash=profile_hash,
        )
        db.add(clone)
        db.flush()
        apply_embedding(clone, db)


def knowledge_cache_token(db: Session, *, workflow_id: UUID) -> str:
    """Identity of the corpus a workflow retrieval cache is allowed to serve."""
    workflow = db.get(models.Workflow, workflow_id)
    if workflow is None:
        return ""
    return ":".join((
        str(workflow.active_knowledge_revision_id or ""),
        str(int(workflow.knowledge_access_generation or 0)),
        str(int(workflow.knowledge_activation_generation or 0)),
    ))


def _logical_keys_for_versions(db: Session, version_ids: set[UUID]) -> dict[UUID, str]:
    if not version_ids:
        return {}
    rows = (
        db.query(
            models.KnowledgeRevisionMember.document_version_id,
            models.KnowledgeSourceDocument.remote_file_id,
        )
        .join(
            models.KnowledgeSourceDocument,
            models.KnowledgeSourceDocument.id == models.KnowledgeRevisionMember.source_document_id,
        )
        .filter(models.KnowledgeRevisionMember.document_version_id.in_(version_ids))
        .all()
    )
    return {version_id: remote for version_id, remote in rows if remote}


def assign_stable_source_ids(db: Session, rows: list[models.KnowledgeDocument]) -> None:
    """Give pasted chunks one source id shared by editable and version rows."""
    version_ids = {
        row.document_version_id
        for row in rows
        if row.source_document_id is None and row.document_version_id is not None
    }
    keys = _logical_keys_for_versions(db, version_ids)
    for row in rows:
        if row.source_document_id is not None:
            continue
        remote = keys.get(row.document_version_id) if row.document_version_id is not None else None
        if remote:
            try:
                row.source_document_id = UUID(str(remote))
                continue
            except ValueError:
                pass
        if row.document_version_id is None:
            row.source_document_id = row.id


def source_identity(db: Session, row: models.KnowledgeDocument) -> UUID:
    """The id delete and omission use for one chunk, including a version copy."""
    if row.source_document_id is not None:
        return row.source_document_id
    if row.document_version_id is not None:
        remote = _logical_keys_for_versions(db, {row.document_version_id}).get(row.document_version_id)
        if remote:
            try:
                return UUID(str(remote))
            except ValueError:
                pass
    return row.id


def _logical_for_chunk_key(
    db: Session,
    *,
    key: str,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
) -> models.KnowledgeSourceDocument | None:
    scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    logical = db.query(models.KnowledgeSourceDocument).filter(
        models.KnowledgeSourceDocument.remote_file_id == key,
        _scope_filter(models.KnowledgeSourceDocument, **scope),
    ).first()
    if logical is not None:
        return logical
    try:
        logical_id = UUID(key)
    except ValueError:
        return None
    return db.query(models.KnowledgeSourceDocument).filter(
        models.KnowledgeSourceDocument.id == logical_id,
        _scope_filter(models.KnowledgeSourceDocument, **scope),
    ).first()


def _seal_once(
    db: Session,
    *,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
    origin: str,
    profile: dict | None,
    omit_source_ids: set[UUID] | None,
) -> models.KnowledgeRevision | None:
    lock_scope(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    assign_stable_source_ids(db, _scope_rows(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id))
    chunks = _working_chunks(
        db,
        knowledge_base_id=knowledge_base_id,
        workflow_id=workflow_id,
        omit_source_ids=omit_source_ids,
    )
    if not chunks:
        return _activate_empty(
            db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id, origin=origin,
        )
    current = _active_revision(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    if (
        current is not None
        and not omit_source_ids
        and all(row.document_version_id is not None for row in chunks)
    ):
        # Connector-staged rows are already sealed. Reindexing their vectors must
        # not mint a second version or lose their connector access epochs.
        return current

    user_id = _owner_id(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    profile = profile or LOCAL_PROFILE
    profile_hash = _profile_hash(profile)
    groups: dict[str, list[models.KnowledgeDocument]] = {}
    for chunk in chunks:
        key = str(chunk.source_document_id or chunk.id)
        groups.setdefault(key, []).append(chunk)

    members: list[tuple[models.KnowledgeSourceDocument, models.KnowledgeDocumentVersion, str]] = []
    for key, rows in groups.items():
        body = [
            {"index": row.chunk_index, "text": row.text, "start": row.chunk_start, "end": row.chunk_end}
            for row in rows
        ]
        content_hash = _sha({"text": body, "profile": profile_hash})
        logical = _logical_for_chunk_key(
            db, key=key, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id,
        )
        if logical is None:
            logical = models.KnowledgeSourceDocument(
                user_id=user_id,
                knowledge_base_id=knowledge_base_id,
                workflow_id=workflow_id,
                origin_kind="legacy_import" if origin == "legacy_import" else origin,
                remote_file_id=key,
                availability="available",
            )
            db.add(logical)
            db.flush()
        template = None
        template_ids = {row.document_version_id for row in rows if row.document_version_id is not None}
        if len(template_ids) == 1:
            template = db.get(models.KnowledgeDocumentVersion, next(iter(template_ids)))
        version_query = db.query(models.KnowledgeDocumentVersion).filter(
            models.KnowledgeDocumentVersion.source_document_id == logical.id,
            models.KnowledgeDocumentVersion.content_hash == content_hash,
            models.KnowledgeDocumentVersion.embedding_profile_hash == profile_hash,
        )
        if template is not None:
            version_query = version_query.filter(
                models.KnowledgeDocumentVersion.source_access_epoch == template.source_access_epoch,
                models.KnowledgeDocumentVersion.document_access_epoch == template.document_access_epoch,
            )
        version = version_query.first()
        if version is None:
            values: dict[str, Any] = {}
            if template is not None:
                values = {
                    "source_id": template.source_id,
                    "source_access_epoch": template.source_access_epoch,
                    "document_access_epoch": template.document_access_epoch,
                    "metadata_hash": template.metadata_hash,
                    "processing_profile_hash": template.processing_profile_hash,
                    "representation_mime": template.representation_mime,
                    "tags_json": list(template.tags_json or []),
                    "parser_version": template.parser_version,
                    "chunker_version": template.chunker_version,
                    "chunk_settings_json": template.chunk_settings_json,
                }
            version = models.KnowledgeDocumentVersion(
                user_id=user_id,
                knowledge_base_id=knowledge_base_id,
                workflow_id=workflow_id,
                source_document_id=logical.id,
                content_hash=content_hash,
                embedding_profile_hash=profile_hash,
                display_name=rows[0].title or rows[0].source_name,
                source_url=rows[0].source_url,
                chunk_count=len(rows),
                sealed_at=datetime.now(timezone.utc),
                **values,
            )
            db.add(version)
            db.flush()
        _copy_version_chunks(db, version, rows, profile_hash)
        members.append((logical, version, content_hash))

    members.sort(key=lambda item: item[0].remote_file_id or "")
    content = {
        "members": [
            {"document": item[0].remote_file_id, "version": item[2], "profile": profile_hash}
            for item in members
        ],
        "profile": profile,
    }
    digest = _sha(content)
    return _insert_revision(
        db,
        user_id=user_id,
        knowledge_base_id=knowledge_base_id,
        workflow_id=workflow_id,
        digest=digest,
        profile=profile,
        member_count=len(members),
        chunk_count=len(chunks),
        origin=origin,
        members=members,
    )


def _insert_revision(
    db: Session,
    *,
    user_id: UUID,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
    digest: str,
    profile: dict,
    member_count: int,
    chunk_count: int,
    origin: str,
    members: list[tuple[models.KnowledgeSourceDocument, models.KnowledgeDocumentVersion, str]],
    settings: dict | None = None,
    origin_job_id: UUID | None = None,
) -> models.KnowledgeRevision:
    """Allocate and point one revision through the canonical owner columns."""
    current = _active_revision(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    if current is not None and current.content_hash == digest:
        return current
    sequence = 1 if current is None else int(current.sequence) + 1
    revision = models.KnowledgeRevision(
        user_id=user_id,
        knowledge_base_id=knowledge_base_id,
        workflow_id=workflow_id,
        sequence=sequence,
        parent_revision_id=current.id if current is not None else None,
        content_hash=digest,
        settings_json=settings or {},
        embedding_profile_json=profile,
        member_count=member_count,
        chunk_count=chunk_count,
        origin=origin,
        origin_job_id=origin_job_id,
        sealed_at=datetime.now(timezone.utc),
    )
    db.add(revision)
    db.flush()
    for ordinal, (logical, version, _content) in enumerate(members):
        db.add(models.KnowledgeRevisionMember(
            revision_id=revision.id,
            source_document_id=logical.id,
            document_version_id=version.id,
            ordinal=ordinal,
        ))
    db.flush()
    _point(db, revision, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    db.flush()
    return revision


def seal_scope(
    db: Session,
    *,
    knowledge_base_id: UUID | None = None,
    workflow_id: UUID | None = None,
    origin: str = "manual",
    profile: dict | None = None,
    omit_source_ids: set[UUID] | None = None,
) -> models.KnowledgeRevision | None:
    """Build one sealed revision from the chunks currently stored for this scope."""
    if (knowledge_base_id is None) == (workflow_id is None):
        raise ValueError("seal_scope requires exactly one scope")
    lock_scope(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    db.flush()
    last_conflict: IntegrityError | None = None
    for _attempt in range(5):
        nested = db.begin_nested()
        try:
            revision = _seal_once(
                db,
                knowledge_base_id=knowledge_base_id,
                workflow_id=workflow_id,
                origin=origin,
                profile=profile,
                omit_source_ids=omit_source_ids,
            )
            nested.commit()
            return revision
        except IntegrityError as exc:
            nested.rollback()
            last_conflict = exc
    raise last_conflict or RuntimeError("Could not allocate a knowledge revision")


def _activate_empty(
    db: Session,
    *,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
    origin: str,
) -> models.KnowledgeRevision | None:
    current = _active_revision(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    if current is not None and current.member_count == 0:
        return current
    if current is None and origin != "delete":
        return None
    user_id = _owner_id(db, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    digest = _sha({"members": [], "profile": LOCAL_PROFILE})
    return _insert_revision(
        db,
        user_id=user_id,
        knowledge_base_id=knowledge_base_id,
        workflow_id=workflow_id,
        digest=digest,
        profile=LOCAL_PROFILE,
        member_count=0,
        chunk_count=0,
        origin=origin,
        members=[],
    )


def _point(
    db: Session,
    revision: models.KnowledgeRevision,
    *,
    knowledge_base_id: UUID | None,
    workflow_id: UUID | None,
) -> None:
    """The sole active-revision/activation-generation writer."""
    owner = _owner_row(
        db,
        user_id=revision.user_id,
        knowledge_base_id=knowledge_base_id,
        workflow_id=workflow_id,
    )
    if owner is None:
        raise RevisionError(404, "knowledge_scope_not_found", "Knowledge scope was not found")
    if knowledge_base_id is not None:
        owner.active_revision_id = revision.id
        owner.activation_generation = int(owner.activation_generation or 0) + 1
    else:
        owner.active_knowledge_revision_id = revision.id
        owner.knowledge_activation_generation = int(owner.knowledge_activation_generation or 0) + 1


def _settings_for_scope(
    db: Session, user_id: UUID, knowledge_base_id: UUID | None, workflow_id: UUID | None,
) -> dict[str, Any]:
    if knowledge_base_id:
        base = db.query(models.KnowledgeBase).filter(
            models.KnowledgeBase.id == knowledge_base_id, models.KnowledgeBase.user_id == user_id,
        ).first()
        if base is None:
            raise RevisionError(404, "knowledge_base_not_found", "Knowledge library was not found")
        return merge_kb_settings(base.settings_json, None)
    return merge_kb_settings(None, None)


def stage_version(
    db: Session, user_id: UUID, *,
    document: models.KnowledgeSourceDocument,
    name: str,
    text: str,
    mime: str,
    source_url: str | None,
    provider_version: str | None = None,
    provider_modified_at: datetime | None = None,
    tags: list[str] | None = None,
    settings: dict[str, Any] | None = None,
) -> models.KnowledgeDocumentVersion:
    """Stage a connector version without exposing it before activation."""
    if not text.strip():
        raise RevisionError(422, "empty_document", "The remote document contains no extractable text")
    if len(text) > 2 * 1024 * 1024:
        raise RevisionError(422, "parsed_text_too_large", "The extracted document exceeds 2 MiB")
    metadata = {
        "display_name": name, "source_url": source_url,
        "provider_modified_at": provider_modified_at.isoformat() if provider_modified_at else None,
        "tags": tags or [],
    }
    effective = merge_kb_settings(settings, None)
    profile = {
        "parser": PARSER_VERSION, "chunker": CHUNKER_VERSION,
        "chunk_settings": effective, "embedding": EMBEDDING_PROFILE,
    }
    content_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
    profile_hash = canonical_hash(profile)
    metadata_hash = canonical_hash(metadata)
    source = None
    if document.source_id is not None:
        source = db.query(models.KnowledgeSource).filter(
            models.KnowledgeSource.id == document.source_id,
            models.KnowledgeSource.user_id == user_id,
        ).first()
        if source is None:
            raise RevisionError(422, "provider_source_required", "Provider versions require a source")
    existing = db.query(models.KnowledgeDocumentVersion).filter(
        models.KnowledgeDocumentVersion.source_document_id == document.id,
        models.KnowledgeDocumentVersion.source_access_epoch == (source.access_epoch if source else 0),
        models.KnowledgeDocumentVersion.document_access_epoch == document.current_access_epoch,
        models.KnowledgeDocumentVersion.content_hash == content_hash,
        models.KnowledgeDocumentVersion.metadata_hash == metadata_hash,
        models.KnowledgeDocumentVersion.processing_profile_hash == profile_hash,
    ).first()
    if existing:
        document.current_observed_version = provider_version
        document.access_valid_until = utcnow() + timedelta(minutes=15)
        document.last_access_checked_at = utcnow()
        document.availability = "available"
        return existing
    version = models.KnowledgeDocumentVersion(
        user_id=user_id,
        knowledge_base_id=document.knowledge_base_id,
        workflow_id=document.workflow_id,
        source_document_id=document.id,
        source_id=source.id if source else None,
        source_access_epoch=source.access_epoch if source else 0,
        provider_version=provider_version,
        provider_modified_at=provider_modified_at,
        content_hash=content_hash,
        metadata_hash=metadata_hash,
        processing_profile_hash=profile_hash,
        representation_mime=mime,
        display_name=name[:512],
        source_url=source_url,
        tags_json=tags or [],
        chunk_settings_json=effective,
        embedding_profile_hash=canonical_hash(EMBEDDING_PROFILE),
        chunk_count=0,
        sealed_at=utcnow(),
        document_access_epoch=document.current_access_epoch,
    )
    db.add(version)
    db.flush()
    chunks = chunk_by_strategy(
        text,
        strategy=effective["chunk_strategy"],
        chunk_size=effective["chunk_size"],
        overlap=effective["chunk_overlap"],
    )
    if not chunks:
        db.rollback()
        raise RevisionError(422, "empty_document", "The document produced no searchable chunks")
    rows = [
        models.KnowledgeDocument(
            knowledge_base_id=document.knowledge_base_id,
            workflow_id=document.workflow_id,
            tags_json=list(tags or []),
            source_url=source_url,
            title=name[:255],
            text=chunk["text"],
            embedding=_hashing_vector(chunk["text"]),
            source_document_id=document.id,
            source_name=name,
            source_mime=mime,
            chunk_index=index,
            chunk_start=chunk["start"],
            chunk_end=chunk["end"],
            document_version_id=version.id,
        )
        for index, chunk in enumerate(chunks)
    ]
    _copy_version_chunks(db, version, rows, version.embedding_profile_hash)
    version.chunk_count = len(chunks)
    document.current_observed_version = provider_version
    document.last_access_checked_at = utcnow()
    if source is not None:
        document.access_valid_until = utcnow() + timedelta(minutes=15)
    document.availability = "available"
    db.flush()
    return version


def activate_candidates(
    db: Session, user_id: UUID, *,
    knowledge_base_id: UUID | None = None,
    workflow_id: UUID | None = None,
    source_id: UUID | None = None,
    candidates: Iterable[models.KnowledgeDocumentVersion],
    origin_job_id: UUID | None = None,
    settings: dict[str, Any] | None = None,
    expected_activation_generation: int | None = None,
    exclude_document_ids: Iterable[UUID] | None = None,
) -> models.KnowledgeRevision:
    """Seal staged candidates while retaining unrelated active members."""
    scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    owner = _owner_row(db, user_id=user_id, **scope)
    if owner is None:
        raise RevisionError(404, "knowledge_scope_not_found", "Knowledge scope was not found")
    pointer = _pointer_from_owner(owner, knowledge_base_id=knowledge_base_id)
    if (
        expected_activation_generation is not None
        and pointer.activation_generation != expected_activation_generation
    ):
        raise RevisionError(409, "revision_activation_conflict", "Another knowledge activation won; rebase before retrying")
    excluded = set(exclude_document_ids or [])
    replacements = list(candidates)
    candidate_docs = {version.source_document_id for version in replacements}
    parent = None
    inherited: list[tuple[UUID, UUID]] = []
    if pointer.active_revision_id:
        parent = db.query(models.KnowledgeRevision).filter(
            models.KnowledgeRevision.id == pointer.active_revision_id,
            models.KnowledgeRevision.user_id == user_id,
        ).first()
        if parent:
            parent_members = db.query(models.KnowledgeRevisionMember).filter(
                models.KnowledgeRevisionMember.revision_id == parent.id,
            ).all()
            parent_versions: dict[UUID, UUID | None] = {}
            if source_id is not None and parent_members:
                parent_versions = {
                    row.id: row.source_id
                    for row in db.query(models.KnowledgeDocumentVersion).filter(
                        models.KnowledgeDocumentVersion.id.in_([m.document_version_id for m in parent_members]),
                    ).all()
                }
            inherited = [
                (member.source_document_id, member.document_version_id)
                for member in parent_members
                if member.source_document_id not in candidate_docs
                and member.source_document_id not in excluded
                and (source_id is None or parent_versions.get(member.document_version_id) != source_id)
            ]
    entries = inherited + [
        (version.source_document_id, version.id)
        for version in replacements
        if version.source_document_id not in excluded
    ]
    by_doc: dict[UUID, UUID] = {}
    for doc_id, version_id in entries:
        by_doc[doc_id] = version_id
    versions = {
        row.id: row for row in db.query(models.KnowledgeDocumentVersion).filter(
            models.KnowledgeDocumentVersion.id.in_(set(by_doc.values())),
            models.KnowledgeDocumentVersion.user_id == user_id,
        ).all()
    } if by_doc else {}
    documents = {
        row.id: row for row in db.query(models.KnowledgeSourceDocument).filter(
            models.KnowledgeSourceDocument.id.in_(set(by_doc)),
            models.KnowledgeSourceDocument.user_id == user_id,
        ).all()
    } if by_doc else {}
    if len(versions) != len(by_doc) or len(documents) != len(by_doc):
        raise RevisionError(409, "revision_activation_failed", "Revision members failed ownership validation")
    for doc_id, version_id in by_doc.items():
        reason = _denied(db, user_id, versions[version_id], documents[doc_id])
        if reason:
            raise RevisionError(409, "revision_activation_failed", "Revision members no longer have live authorization")
    ordered = sorted(by_doc.items(), key=lambda item: str(item[0]))
    manifest = []
    chunk_count = 0
    members = []
    for doc_id, version_id in ordered:
        version = versions[version_id]
        manifest.append({
            "source_document_id": str(doc_id), "document_version_id": str(version_id),
            "content_hash": version.content_hash, "metadata_hash": version.metadata_hash,
            "processing_profile_hash": version.processing_profile_hash,
            "source_epoch": version.source_access_epoch, "document_epoch": version.document_access_epoch,
        })
        chunk_count += version.chunk_count
        members.append((documents[doc_id], version, version.content_hash))
    if chunk_count > MAX_LIBRARY_CHUNKS:
        raise RevisionError(422, "knowledge_chunk_limit", "A revision cannot exceed 5,000 chunks")
    effective = merge_kb_settings(
        settings if settings is not None else _settings_for_scope(db, user_id, knowledge_base_id, workflow_id), None,
    )
    content_hash = canonical_hash({
        "members": manifest, "settings": effective,
        "parser": PARSER_VERSION, "chunker": CHUNKER_VERSION, "embedding": EMBEDDING_PROFILE,
    })
    return _insert_revision(
        db,
        user_id=user_id,
        knowledge_base_id=knowledge_base_id,
        workflow_id=workflow_id,
        digest=content_hash,
        profile=EMBEDDING_PROFILE,
        member_count=len(ordered),
        chunk_count=chunk_count,
        origin="connector" if source_id is not None else "manual",
        origin_job_id=origin_job_id,
        settings=effective,
        members=members,
    )


def activate_manual_documents(
    db: Session, user_id: UUID, *, knowledge_base_id: UUID,
    documents: list[dict[str, Any]], settings: dict[str, Any] | None = None,
) -> models.KnowledgeRevision:
    """Compatibility wrapper for callers that stage logical manual documents."""
    versions = []
    for item in documents:
        document = item["document"]
        if document not in db:
            db.add(document)
            db.flush()
        versions.append(stage_version(
            db, user_id, document=document, name=item["name"], text=item["text"],
            mime=item.get("mime") or "text/plain", source_url=item.get("source_url"),
            provider_version=item.get("provider_version"), tags=item.get("tags") or [], settings=settings,
        ))
    return activate_candidates(
        db, user_id, knowledge_base_id=knowledge_base_id, candidates=versions, settings=settings,
    )


def activate_manual_inline(
    db: Session, user_id: UUID, workflow_id: UUID, *,
    documents: list[dict[str, Any]], settings: dict[str, Any] | None = None,
) -> models.KnowledgeRevision:
    """Compatibility wrapper for the local workflow-inline upload caller."""
    candidates = []
    for doc in documents:
        logical = models.KnowledgeSourceDocument(
            user_id=user_id,
            workflow_id=workflow_id,
            origin_kind="manual",
            remote_file_id=str(doc.get("remote_file_id") or doc["name"]),
            availability="available",
        )
        db.add(logical)
        db.flush()
        candidates.append(stage_version(
            db, user_id, document=logical, name=doc["name"], text=doc.get("text") or "",
            mime=doc.get("mime") or "text/plain", source_url=doc.get("source_url"),
            tags=doc.get("tags"), settings=settings,
        ))
    return activate_candidates(db, user_id, workflow_id=workflow_id, candidates=candidates, settings=settings)


def query_revision(
    db: Session, user_id: UUID, revision_id: UUID, *, query: str,
    settings_override: dict[str, Any] | None = None,
    tags: list[str] | None = None,
    top_k: int | None = None,
    method: str | None = None,
) -> dict[str, Any]:
    stamp = assert_revision_allowed(db, user_id, revision_id)
    revision = db.query(models.KnowledgeRevision).filter(
        models.KnowledgeRevision.id == revision_id, models.KnowledgeRevision.user_id == user_id,
    ).one()
    active = merge_kb_settings(revision.settings_json, settings_override)
    if method and method != "library":
        if method not in RETRIEVAL_METHODS:
            raise RevisionError(400, "invalid_retrieval_method", "Unknown retrieval method")
        active["retrieval_method"] = method
    if top_k is not None:
        active["top_k"] = max(1, min(20, int(top_k)))
    wanted_tags = normalize_tags(tags)
    members = db.query(models.KnowledgeRevisionMember).filter(
        models.KnowledgeRevisionMember.revision_id == revision.id,
    ).all()
    version_ids = [member.document_version_id for member in members]
    chunks = db.query(models.KnowledgeDocument).filter(
        models.KnowledgeDocument.document_version_id.in_(version_ids),
    ).order_by(models.KnowledgeDocument.chunk_index.asc(), models.KnowledgeDocument.id.asc()).all() if version_ids else []
    versions = {
        row.id: row for row in db.query(models.KnowledgeDocumentVersion).filter(
            models.KnowledgeDocumentVersion.id.in_(version_ids),
            models.KnowledgeDocumentVersion.user_id == user_id,
        ).all()
    } if version_ids else {}
    logical_documents = {
        row.id: row for row in db.query(models.KnowledgeSourceDocument).filter(
            models.KnowledgeSourceDocument.id.in_([member.source_document_id for member in members]),
            models.KnowledgeSourceDocument.user_id == user_id,
        ).all()
    } if members else {}
    docs: list[dict[str, Any]] = []
    chunk_versions: dict[str, models.KnowledgeDocumentVersion] = {}
    for row in chunks:
        version = versions.get(row.document_version_id)
        if version is None:
            continue
        row_tags = list(row.tags_json or version.tags_json or [])
        if wanted_tags and any(tag not in row_tags for tag in wanted_tags):
            continue
        source_mime = row.source_mime or version.representation_mime
        chunk_versions[str(row.id)] = version
        docs.append({
            "id": str(row.id),
            "title": version.display_name or row.title,
            "text": row.text,
            "embedding": row.embedding,
            "source_name": row.source_name or version.display_name,
            "source_mime": source_mime,
            "source_document_id": str(version.source_document_id),
            "source_url": row.source_url or version.source_url,
            "chunk_index": row.chunk_index,
            "char_start": row.chunk_start,
            "char_end": row.chunk_end,
            "tags": row_tags,
            "media_kind": _source_processing_from_mime(source_mime).get("media_kind"),
            "processing": _source_processing_from_mime(source_mime).get("processing"),
        })
    if len(docs) > MAX_LIBRARY_CHUNKS:
        raise RevisionError(400, "knowledge_chunk_limit", "The revision exceeds the retrieval chunk limit")
    asked = query.strip()
    if not asked:
        raise RevisionError(400, "query_required", "Query is required")
    rewrite_note = {"requested": active["query_rewrite"], "applied": False}
    if active["query_rewrite"] == "llm":
        rewritten = _rewrite_query(asked, str(user_id))
        if not rewritten:
            raise RevisionError(503, "query_rewrite_unavailable", "The requested LLM query rewrite is unavailable", retryable=True)
        asked = rewritten
        rewrite_note["applied"] = True
    hits, method_used = _retrieve(asked, docs, active)
    hits = apply_min_score(hits, active["min_score"])
    rerank_note = {"requested": active["reranker"], "applied": False}
    if active["reranker"] == "llm" and hits:
        head, tail = hits[:active["rerank_candidates"]], hits[active["rerank_candidates"]:]
        reranked = _rerank(asked, head, str(user_id))
        if reranked is None:
            raise RevisionError(503, "rerank_unavailable", "The requested LLM reranker is unavailable", retryable=True)
        hits = reranked + tail
        rerank_note["applied"] = True
    hits = hits[:active["top_k"]]
    citations = []
    for rank, hit in enumerate(hits, start=1):
        citation = _citation(rank, hit)
        version = chunk_versions.get(str(hit.get("id")))
        logical = logical_documents.get(version.source_document_id) if version else None
        citation.update({
            "revision_id": str(revision.id),
            "knowledge_base_id": str(revision.knowledge_base_id) if revision.knowledge_base_id else None,
            "document_version_id": str(version.id) if version else None,
            "chunk_id": hit.get("id"),
            "provider_file_id": logical.remote_file_id if logical else None,
            "imported_at": version.created_at if version else None,
        })
        citations.append(citation)
    return {
        "revision_id": str(revision.id), "content_hash": revision.content_hash,
        "access_generation": stamp.access_generation, "scope_kind": stamp.scope_kind,
        "scope_id": stamp.scope_id, "query": asked, "method": method_used,
        "settings": active, "rewrite": rewrite_note, "rerank": rerank_note,
        "results": hits, "citations": citations,
    }


def revision_summary(db: Session, user_id: UUID, revision: models.KnowledgeRevision) -> dict[str, Any]:
    pointer = _read_pointer(
        db,
        user_id=user_id,
        knowledge_base_id=revision.knowledge_base_id,
        workflow_id=revision.workflow_id,
    )
    try:
        assert_revision_allowed(db, user_id, revision.id)
        access_status = "allowed"
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        access_status = "expired" if detail.get("code") == "knowledge_access_unverified" else "denied"
    return {
        "id": revision.id, "sequence": revision.sequence, "content_hash": revision.content_hash,
        "member_count": revision.member_count, "chunk_count": revision.chunk_count,
        "created_at": revision.created_at, "sealed_at": revision.sealed_at,
        "active": bool(pointer and pointer.active_revision_id == revision.id),
        "access_status": access_status,
    }


def backfill_all(db: Session) -> int:
    """Seal existing manual chunks once. Safe to repeat."""
    sealed = 0
    for base in db.query(models.KnowledgeBase).all():
        if base.active_revision_id is None:
            revision = seal_scope(
                db, knowledge_base_id=base.id, origin="legacy_import", profile=LEGACY_PROFILE,
            )
            if revision is not None:
                sealed += 1
    for workflow in db.query(models.Workflow).all():
        has_chunks = db.query(models.KnowledgeDocument.id).filter(
            models.KnowledgeDocument.workflow_id == workflow.id,
        ).first()
        if has_chunks is not None and workflow.active_knowledge_revision_id is None:
            revision = seal_scope(
                db, workflow_id=workflow.id, origin="legacy_import", profile=LEGACY_PROFILE,
            )
            if revision is not None:
                sealed += 1
    return sealed
