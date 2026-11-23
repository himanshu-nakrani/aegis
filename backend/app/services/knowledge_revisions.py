"""Immutable knowledge revisions, activation, and fail-closed revision reads."""
from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.db import knowledge_models as km
from app.db import models
from app.db.database import SessionLocal
from app.services.documents import chunk_by_strategy
from app.services.embeddings import _hashing_vector
from app.services.knowledge_library import _citation, _rerank, _retrieve, _rewrite_query, _source_processing_from_mime
from app.services.retrieval import (
    MAX_LIBRARY_CHUNKS,
    RETRIEVAL_METHODS,
    apply_min_score,
    merge_kb_settings,
    normalize_tags,
)

EMBEDDING_PROFILE = {"name": "local_hashing_v1", "dimensions": 768}
PARSER_VERSION = "documents_v1"
CHUNKER_VERSION = "retrieval_v1"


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
            sources = db.query(km.KnowledgeSource).filter(
                km.KnowledgeSource.paused.is_(False),
                km.KnowledgeSource.status.notin_(("disconnected", "disconnecting", "syncing")),
                km.KnowledgeSource.access_status == "allowed",
                km.KnowledgeSource.active_job_id.is_(None),
                or_(km.KnowledgeSource.next_sync_at <= now, km.KnowledgeSource.next_access_check_at <= now),
            ).limit(100).all()
            for source in sources:
                claimed_at = source.next_sync_at
                source_id = source.id
                claimed = db.execute(update(km.KnowledgeSource).where(
                    km.KnowledgeSource.id == source_id,
                    km.KnowledgeSource.active_job_id.is_(None),
                    km.KnowledgeSource.paused.is_(False),
                    km.KnowledgeSource.next_sync_at.is_not(None),
                    km.KnowledgeSource.next_sync_at <= now,
                ).values(active_job_id=source.id)).rowcount
                if claimed != 1:
                    continue
                db.flush()
                connection = db.query(km.KnowledgeConnection).filter(
                    km.KnowledgeConnection.id == source.connection_id,
                    km.KnowledgeConnection.user_id == source.user_id,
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


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime | None) -> datetime | None:
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def canonical_hash(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str).encode("utf-8")
    ).hexdigest()


@dataclass(frozen=True)
class AccessStamp:
    scope_kind: str
    scope_id: str
    revision_id: str
    access_generation: int
    valid_until: datetime | None


class RevisionError(HTTPException):
    def __init__(self, status_code: int, code: str, message: str, *, retryable: bool = False):
        super().__init__(status_code=status_code, detail={
            "code": code, "message": message, "retryable": retryable,
            "job_id": None, "retry_at": None,
        })
        self.code = code


def _scope_values(*, knowledge_base_id: UUID | None, workflow_id: UUID | None) -> dict[str, UUID | None]:
    if (knowledge_base_id is None) == (workflow_id is None):
        raise ValueError("Exactly one knowledge revision scope is required")
    return {"knowledge_base_id": knowledge_base_id, "workflow_id": workflow_id}


def _scope_filter(query, model, *, knowledge_base_id: UUID | None, workflow_id: UUID | None):
    if knowledge_base_id is not None:
        return query.filter(model.knowledge_base_id == knowledge_base_id, model.workflow_id.is_(None))
    return query.filter(model.workflow_id == workflow_id, model.knowledge_base_id.is_(None))


def _pointer(
    db: Session, user_id: UUID, *, knowledge_base_id: UUID | None, workflow_id: UUID | None,
    create: bool = False,
) -> km.KnowledgeRevisionPointer | None:
    scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    query = db.query(km.KnowledgeRevisionPointer).filter(km.KnowledgeRevisionPointer.user_id == user_id)
    pointer = _scope_filter(query, km.KnowledgeRevisionPointer, **scope).first()
    if pointer is None and create:
        pointer = km.KnowledgeRevisionPointer(user_id=user_id, **scope)
        db.add(pointer)
        db.flush()
    return pointer


def get_pointer(
    db: Session, user_id: UUID, *, knowledge_base_id: UUID | None = None, workflow_id: UUID | None = None
) -> km.KnowledgeRevisionPointer | None:
    return _pointer(db, user_id, knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)


def resolve_active_revision(
    db: Session, user_id: UUID, *, knowledge_base_id: UUID | None = None, workflow_id: UUID | None = None
) -> dict[str, Any]:
    scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    pointer = _pointer(db, user_id, **scope)
    scope_id = knowledge_base_id or workflow_id
    revision = None
    if pointer and pointer.active_revision_id:
        revision = db.query(km.KnowledgeRevision).filter(
            km.KnowledgeRevision.id == pointer.active_revision_id,
            km.KnowledgeRevision.user_id == user_id,
            km.KnowledgeRevision.sealed_at.is_not(None),
        ).first()
    if revision is None:
        scope_id = knowledge_base_id or workflow_id
        raise RevisionError(404, "knowledge_revision_not_found", "No sealed revision is active for this knowledge scope")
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
    revision: km.KnowledgeRevision,
    member: km.KnowledgeRevisionMember,
    version: km.KnowledgeDocumentVersion,
    document: km.KnowledgeSourceDocument,
) -> str | None:
    if document.availability != "available":
        return document.denial_reason or "knowledge_revision_revoked"
    source = None
    if version.source_id:
        source = db.query(km.KnowledgeSource).filter(
            km.KnowledgeSource.id == version.source_id,
            km.KnowledgeSource.user_id == user_id,
        ).first()
        if source is None or source.status in {"disconnecting", "disconnected"} or source.access_status != "allowed":
            return "knowledge_revision_revoked"
    denials = db.query(km.KnowledgeAccessDenial).filter(
        km.KnowledgeAccessDenial.user_id == user_id,
        km.KnowledgeAccessDenial.knowledge_base_id == revision.knowledge_base_id,
        km.KnowledgeAccessDenial.workflow_id == revision.workflow_id,
    ).all()
    for denial in denials:
        if denial.source_document_id == document.id and version.document_access_epoch <= denial.through_document_epoch and (source is None or version.source_access_epoch < source.access_epoch):
            return denial.reason
        if denial.source_id is not None and version.source_id == denial.source_id and version.source_access_epoch <= denial.through_source_epoch:
            return denial.reason
    if source:
        if source.access_epoch != version.source_access_epoch or document.current_access_epoch > version.document_access_epoch:
            return "knowledge_access_unverified"
        receipt = _aware(document.access_valid_until)
        if receipt is None or receipt <= utcnow():
            return "knowledge_access_unverified"
    return None


def assert_revision_allowed(db: Session, user_id: UUID, revision_id: UUID) -> AccessStamp:
    revision = db.query(km.KnowledgeRevision).filter(
        km.KnowledgeRevision.id == revision_id,
        km.KnowledgeRevision.user_id == user_id,
        km.KnowledgeRevision.sealed_at.is_not(None),
    ).first()
    if revision is None:
        raise RevisionError(404, "knowledge_revision_not_found", "Knowledge revision was not found")
    members = db.query(km.KnowledgeRevisionMember).filter(
        km.KnowledgeRevisionMember.revision_id == revision.id
    ).all()
    versions = {
        row.id: row for row in db.query(km.KnowledgeDocumentVersion).filter(
            km.KnowledgeDocumentVersion.id.in_([m.document_version_id for m in members]),
            km.KnowledgeDocumentVersion.user_id == user_id,
        ).all()
    } if members else {}
    documents = {
        row.id: row for row in db.query(km.KnowledgeSourceDocument).filter(
            km.KnowledgeSourceDocument.id.in_([m.source_document_id for m in members]),
            km.KnowledgeSourceDocument.user_id == user_id,
        ).all()
    } if members else {}
    expiry: datetime | None = None
    for member in members:
        version = versions.get(member.document_version_id)
        document = documents.get(member.source_document_id)
        if version is None or document is None:
            raise RevisionError(409, "knowledge_revision_revoked", "The knowledge revision is incomplete")
        denial = _denied(db, user_id, revision, member, version, document)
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
    pointer = _pointer(
        db, user_id,
        knowledge_base_id=revision.knowledge_base_id, workflow_id=revision.workflow_id,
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


def deny_document(
    db: Session, user_id: UUID, source_document_id: UUID, reason: str,
) -> km.KnowledgeSourceDocument:
    document = db.query(km.KnowledgeSourceDocument).filter(
        km.KnowledgeSourceDocument.id == source_document_id,
        km.KnowledgeSourceDocument.user_id == user_id,
    ).first()
    if document is None:
        raise RevisionError(404, "knowledge_document_not_found", "Knowledge document was not found")
    document.availability = "denied"
    document.denied_through_epoch = max(document.denied_through_epoch, document.current_access_epoch)
    document.denial_reason = reason
    document.denied_at = utcnow()
    document.access_valid_until = utcnow()
    db.add(km.KnowledgeAccessDenial(
        user_id=user_id,
        knowledge_base_id=document.knowledge_base_id,
        workflow_id=document.workflow_id,
        source_document_id=document.id,
        through_source_epoch=0,
        through_document_epoch=document.denied_through_epoch,
        reason=reason,
    ))
    pointer = _pointer(
        db, user_id,
        knowledge_base_id=document.knowledge_base_id, workflow_id=document.workflow_id, create=True,
    )
    pointer.access_generation += 1
    return document


def deny_source(
    db: Session, user_id: UUID, source_id: UUID, reason: str,
) -> int:
    source = db.query(km.KnowledgeSource).filter(
        km.KnowledgeSource.id == source_id, km.KnowledgeSource.user_id == user_id,
    ).first()
    if source is None:
        raise RevisionError(404, "knowledge_source_not_found", "Knowledge source was not found")
    now = utcnow()
    source.access_status = "denied"
    source.last_error_code = reason
    source.last_error_at = now
    source.next_sync_at = None
    db.add(km.KnowledgeAccessDenial(
        user_id=user_id,
        knowledge_base_id=source.knowledge_base_id,
        source_id=source.id,
        through_source_epoch=source.access_epoch,
        reason=reason,
    ))
    documents = db.query(km.KnowledgeSourceDocument).filter(
        km.KnowledgeSourceDocument.source_id == source.id,
        km.KnowledgeSourceDocument.user_id == user_id,
    ).all()
    for document in documents:
        document.availability = "denied"
        document.denied_through_epoch = max(document.denied_through_epoch, document.current_access_epoch)
        document.denial_reason = reason
        document.denied_at = now
        document.access_valid_until = now
    pointer = _pointer(
        db, user_id, knowledge_base_id=source.knowledge_base_id, workflow_id=None, create=True,
    )
    pointer.access_generation += 1
    return len(documents)


def reauthorize_source(db: Session, user_id: UUID, source_id: UUID) -> km.KnowledgeSource:
    """Advance epochs and invalidate receipts; a provider refresh must restage content."""
    source = db.query(km.KnowledgeSource).filter(
        km.KnowledgeSource.id == source_id, km.KnowledgeSource.user_id == user_id,
    ).first()
    if source is None:
        raise RevisionError(404, "knowledge_source_not_found", "Knowledge source was not found")
    db.flush()
    source.access_epoch += 1
    source.access_status = "allowed"
    # Preserve old tombstones; only a newly staged epoch may become eligible.
    for denial in db.query(km.KnowledgeAccessDenial).filter(
        km.KnowledgeAccessDenial.source_id == source.id
    ).all():
        denial.through_source_epoch = source.access_epoch - 2
    for document in db.query(km.KnowledgeSourceDocument).filter(
        km.KnowledgeSourceDocument.source_id == source.id
    ).all():
        document.current_access_epoch += 1
        document.availability = "available"
        document.denial_reason = None
        document.access_valid_until = utcnow() + timedelta(minutes=15)
    return source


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
    document: km.KnowledgeSourceDocument,
    name: str,
    text: str,
    mime: str,
    source_url: str | None,
    provider_version: str | None = None,
    provider_modified_at: datetime | None = None,
    tags: list[str] | None = None,
    settings: dict[str, Any] | None = None,
) -> km.KnowledgeDocumentVersion:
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
        source = db.query(km.KnowledgeSource).filter(km.KnowledgeSource.id == document.source_id).first()
        if source is None:
            raise RevisionError(422, "provider_source_required", "Provider versions require a source")
    existing = db.query(km.KnowledgeDocumentVersion).filter(
        km.KnowledgeDocumentVersion.source_document_id == document.id,
        km.KnowledgeDocumentVersion.source_access_epoch == (source.access_epoch if source else 0),
        km.KnowledgeDocumentVersion.document_access_epoch == document.current_access_epoch,
        km.KnowledgeDocumentVersion.content_hash == content_hash,
        km.KnowledgeDocumentVersion.metadata_hash == metadata_hash,
        km.KnowledgeDocumentVersion.processing_profile_hash == profile_hash,
    ).first()
    if existing:
        document.current_observed_version = provider_version
        document.access_valid_until = utcnow() + timedelta(minutes=15)
        document.last_access_checked_at = utcnow()
        document.availability = "available"
        return existing
    version = km.KnowledgeDocumentVersion(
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
    for index, chunk in enumerate(chunks):
        db.add(km.KnowledgeRevisionChunk(
            user_id=user_id,
            knowledge_base_id=document.knowledge_base_id,
            workflow_id=document.workflow_id,
            document_version_id=version.id,
            chunk_index=index,
            text=chunk["text"],
            embedding=_hashing_vector(chunk["text"]),
            chunk_start=chunk["start"],
            chunk_end=chunk["end"],
            content_hash=hashlib.sha256(chunk["text"].encode("utf-8")).hexdigest(),
            embedding_profile_hash=version.embedding_profile_hash,
        ))
    version.chunk_count = len(chunks)
    document.current_observed_version = provider_version
    document.last_access_checked_at = utcnow()
    if source is not None:
        document.access_valid_until = utcnow() + timedelta(minutes=15)
    document.availability = "available"
    db.flush()
    return version


def activate_manual_documents(
    db: Session, user_id: UUID, *, knowledge_base_id: UUID,
    documents: list[dict[str, Any]], settings: dict[str, Any] | None = None,
) -> km.KnowledgeRevision:
    """Seal manual uploads without fabricating provider authorization."""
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


def activate_candidates(
    db: Session, user_id: UUID, *,
    knowledge_base_id: UUID | None = None,
    workflow_id: UUID | None = None,
    source_id: UUID | None = None,
    candidates: Iterable[km.KnowledgeDocumentVersion],
    origin_job_id: UUID | None = None,
    settings: dict[str, Any] | None = None,
    expected_activation_generation: int | None = None,
    exclude_document_ids: Iterable[UUID] | None = None,
) -> km.KnowledgeRevision:
    """Seal candidates while optionally removing explicitly deleted documents."""
    excluded = set(exclude_document_ids or [])
    """Seal a whole-scope revision in one transaction, preserving other members."""
    scope = _scope_values(knowledge_base_id=knowledge_base_id, workflow_id=workflow_id)
    replacements = list(candidates)
    candidate_docs = {version.source_document_id for version in replacements}
    # The caller supplies every retained document for source_id. Missing or
    # denied rows are omitted while unrelated active members are inherited.
    pointer = _pointer(db, user_id, **scope, create=True)
    if expected_activation_generation is not None and pointer.activation_generation != expected_activation_generation:
        raise RevisionError(409, "revision_activation_conflict", "Another knowledge activation won; rebase before retrying")
    parent = None
    inherited: list[tuple[UUID, UUID]] = []
    if pointer.active_revision_id:
        parent = db.query(km.KnowledgeRevision).filter(
            km.KnowledgeRevision.id == pointer.active_revision_id,
            km.KnowledgeRevision.user_id == user_id,
        ).first()
        if parent:
            inherited = [
                (member.source_document_id, member.document_version_id)
                for member in db.query(km.KnowledgeRevisionMember).filter(
                    km.KnowledgeRevisionMember.revision_id == parent.id
                ).all()
                if member.source_document_id not in candidate_docs and member.source_document_id not in excluded
                and not (
                    source_id is not None
                    and db.query(km.KnowledgeDocumentVersion).filter(
                        km.KnowledgeDocumentVersion.id == member.document_version_id,
                        km.KnowledgeDocumentVersion.source_id == source_id,
                    ).first()
                )
            ]
    entries = inherited + [(version.source_document_id, version.id) for version in replacements if version.source_document_id not in excluded]
    by_doc: dict[UUID, UUID] = {}
    for doc_id, version_id in entries:
        by_doc[doc_id] = version_id
    versions = {
        row.id: row for row in db.query(km.KnowledgeDocumentVersion).filter(
            km.KnowledgeDocumentVersion.id.in_(set(by_doc.values())),
            km.KnowledgeDocumentVersion.user_id == user_id,
        ).all()
    } if by_doc else {}
    if len(versions) != len(by_doc):
        raise RevisionError(409, "revision_activation_failed", "Revision members failed ownership validation")
    for doc_id, version_id in by_doc.items():
        document = db.query(km.KnowledgeSourceDocument).filter(
            km.KnowledgeSourceDocument.id == doc_id
        ).first()
        version = versions[version_id]
        if document is None:
            raise RevisionError(409, "revision_activation_failed", "Revision logical document is missing")
        reason = _denied(db, user_id, parent or km.KnowledgeRevision(
            user_id=user_id, **scope, sequence=0, content_hash="", member_count=0,
            chunk_count=0, sealed_at=utcnow(),
        ), km.KnowledgeRevisionMember(
            revision_id=parent.id if parent else version.id,
            source_document_id=doc_id, document_version_id=version.id, ordinal=0,
        ), version, document)
        if reason:
            raise RevisionError(409, "revision_activation_failed", "Revision members no longer have live authorization")
    ordered = sorted(by_doc.items(), key=lambda item: str(item[0]))
    manifest = []
    chunk_count = 0
    for ordinal, (doc_id, version_id) in enumerate(ordered):
        version = versions[version_id]
        document = db.query(km.KnowledgeSourceDocument).filter(km.KnowledgeSourceDocument.id == doc_id).first()
        manifest.append({
            "source_document_id": str(doc_id), "document_version_id": str(version_id),
            "content_hash": version.content_hash, "metadata_hash": version.metadata_hash,
            "processing_profile_hash": version.processing_profile_hash,
            "source_epoch": version.source_access_epoch, "document_epoch": version.document_access_epoch,
        })
        chunk_count += version.chunk_count
    if chunk_count > MAX_LIBRARY_CHUNKS:
        raise RevisionError(422, "knowledge_chunk_limit", "A revision cannot exceed 5,000 chunks")
    effective = merge_kb_settings(
        settings if settings is not None else _settings_for_scope(db, user_id, knowledge_base_id, workflow_id), None
    )
    content_hash = canonical_hash({
        "members": manifest, "settings": effective,
        "parser": PARSER_VERSION, "chunker": CHUNKER_VERSION, "embedding": EMBEDDING_PROFILE,
    })
    if parent and parent.content_hash == content_hash:
        pointer.active_revision_id = parent.id
        db.flush()
        return parent
    sequence = db.query(func.max(km.KnowledgeRevision.sequence)).filter(
        km.KnowledgeRevision.user_id == user_id
    )
    sequence = _scope_filter(sequence, km.KnowledgeRevision, **scope).scalar() or 0
    revision = km.KnowledgeRevision(
        user_id=user_id,
        **scope,
        sequence=sequence + 1,
        parent_revision_id=parent.id if parent else None,
        content_hash=content_hash,
        settings_json=effective,
        embedding_profile_json=EMBEDDING_PROFILE,
        member_count=len(ordered),
        chunk_count=chunk_count,
        sealed_at=utcnow(),
        origin_job_id=origin_job_id,
    )
    db.add(revision)
    db.flush()
    for ordinal, (doc_id, version_id) in enumerate(ordered):
        db.add(km.KnowledgeRevisionMember(
            revision_id=revision.id,
            source_document_id=doc_id,
            document_version_id=version_id,
            ordinal=ordinal,
        ))
    pointer.active_revision_id = revision.id
    pointer.activation_generation += 1
    db.flush()
    return revision



def query_revision(
    db: Session, user_id: UUID, revision_id: UUID, *, query: str,
    settings_override: dict[str, Any] | None = None,
    tags: list[str] | None = None,
    top_k: int | None = None,
    method: str | None = None,
) -> dict[str, Any]:
    stamp = assert_revision_allowed(db, user_id, revision_id)
    revision = db.query(km.KnowledgeRevision).filter(km.KnowledgeRevision.id == revision_id).one()
    active = merge_kb_settings(revision.settings_json, settings_override)
    if method and method != "library":
        if method not in RETRIEVAL_METHODS:
            raise RevisionError(400, "invalid_retrieval_method", "Unknown retrieval method")
        active["retrieval_method"] = method
    if top_k is not None:
        active["top_k"] = max(1, min(20, int(top_k)))
    wanted_tags = normalize_tags(tags)
    members = db.query(km.KnowledgeRevisionMember).filter(
        km.KnowledgeRevisionMember.revision_id == revision.id
    ).all()
    version_ids = [member.document_version_id for member in members]
    chunks = db.query(km.KnowledgeRevisionChunk).filter(
        km.KnowledgeRevisionChunk.document_version_id.in_(version_ids),
        km.KnowledgeRevisionChunk.user_id == user_id,
    ).all() if version_ids else []
    versions = {
        row.id: row for row in db.query(km.KnowledgeDocumentVersion).filter(
            km.KnowledgeDocumentVersion.id.in_(version_ids)
        ).all()
    } if version_ids else {}
    docs: list[dict[str, Any]] = []
    for row in chunks:
        version = versions.get(row.document_version_id)
        if version is None:
            continue
        row_tags = list(version.tags_json or [])
        if wanted_tags and any(tag not in row_tags for tag in wanted_tags):
            continue
        docs.append({
            "id": str(row.id), "title": version.display_name, "text": row.text,
            "embedding": row.embedding, "source_name": version.display_name,
            "source_mime": version.representation_mime,
            "source_document_id": str(version.source_document_id),
            "source_url": version.source_url, "chunk_index": row.chunk_index,
            "char_start": row.chunk_start, "char_end": row.chunk_end,
            "media_kind": _source_processing_from_mime(version.representation_mime).get("media_kind"),
            "processing": _source_processing_from_mime(version.representation_mime).get("processing"),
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
        from app.services import knowledge_library
        reranked = knowledge_library._rerank(asked, head, str(user_id))
        if reranked is None:
            raise RevisionError(503, "rerank_unavailable", "The requested LLM reranker is unavailable", retryable=True)
        hits = reranked + tail
        rerank_note["applied"] = True
    hits = hits[:active["top_k"]]
    citations = []
    for rank, hit in enumerate(hits, start=1):
        citation = _citation(rank, hit)
        version = next((v for v in versions.values() if str(v.source_document_id) == hit.get("source_document_id")), None)
        citation.update({
            "revision_id": str(revision.id),
            "knowledge_base_id": str(revision.knowledge_base_id) if revision.knowledge_base_id else None,
            "document_version_id": str(version.id) if version else None,
            "chunk_id": hit.get("id"),
            "provider_file_id": None,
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


def revision_summary(db: Session, user_id: UUID, revision: km.KnowledgeRevision) -> dict[str, Any]:
    pointer = _pointer(
        db, user_id, knowledge_base_id=revision.knowledge_base_id, workflow_id=revision.workflow_id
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


def activate_manual_inline(db: Session, user_id: UUID, workflow_id: UUID, *, documents: list[dict[str, Any]], settings: dict[str, Any] | None = None) -> km.KnowledgeRevision:
    """Stage and seal workflow-local documents in one immutable revision."""
    candidates = []
    for doc in documents:
        logical = km.KnowledgeSourceDocument(user_id=user_id, workflow_id=workflow_id, origin_kind="manual", remote_file_id=str(doc.get("remote_file_id") or doc["name"]), availability="available")
        db.add(logical)
        db.flush()
        candidates.append(stage_version(db, user_id, document=logical, name=doc["name"], text=doc.get("text") or "", mime=doc.get("mime") or "text/plain", source_url=doc.get("source_url"), tags=doc.get("tags"), settings=settings))
    pointer = _pointer(db, user_id, knowledge_base_id=None, workflow_id=workflow_id)
    if pointer and pointer.active_revision_id:
        for member in db.query(km.KnowledgeRevisionMember).filter(km.KnowledgeRevisionMember.revision_id == pointer.active_revision_id).all():
            if member.source_document_id not in {row.source_document_id for row in candidates}:
                old = db.get(km.KnowledgeDocumentVersion, member.document_version_id)
                if old:
                    candidates.append(old)
    return activate_candidates(db, user_id, workflow_id=workflow_id, candidates=candidates, settings=settings)
