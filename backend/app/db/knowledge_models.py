"""Owner-scoped knowledge connectors and immutable, revision-owned content.

This module deliberately owns its chunk table.  Connector staging never writes
``knowledge_documents``; a chunk is readable only through a sealed revision
member and its authorization overlays.  The parent migration must import this
module before metadata creation/autogeneration.
"""
from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.database import Base
from app.db.models import JSONType


_SCOPE = (
    "(knowledge_base_id IS NOT NULL AND workflow_id IS NULL) OR "
    "(knowledge_base_id IS NULL AND workflow_id IS NOT NULL)"
)


class KnowledgeConnection(Base):
    __tablename__ = "knowledge_connections"
    __table_args__ = (
        UniqueConstraint(
            "user_id", "provider", "oauth_client_identity", "google_sub",
            name="uq_knowledge_connection_identity",
        ),
        Index("ix_knowledge_connections_user_status", "user_id", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    provider: Mapped[str] = mapped_column(String(32), nullable=False)
    oauth_client_identity: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    google_sub: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    email_display: Mapped[str | None] = mapped_column(String(320))
    scopes_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="connected")
    credential_generation: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    token_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    encrypted_token_json: Mapped[str | None] = mapped_column(Text)
    access_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    refresh_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_auth_error_code: Mapped[str | None] = mapped_column(String(96))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    disconnected_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class KnowledgeOAuthAttempt(Base):
    __tablename__ = "knowledge_oauth_attempts"
    __table_args__ = (
        UniqueConstraint("state_hash", name="uq_knowledge_oauth_state"),
        Index("ix_knowledge_oauth_attempt_expiry", "expires_at", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    knowledge_base_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_bases.id", ondelete="CASCADE"), nullable=False
    )
    reconnect_connection_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("knowledge_connections.id"), nullable=True
    )
    initiator_key_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    state_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    browser_binding_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    nonce_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    encrypted_verifier: Mapped[str] = mapped_column(Text, nullable=False)
    encrypted_pending_tokens: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    result_json: Mapped[dict | None] = mapped_column(JSONType)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class KnowledgeSource(Base):
    __tablename__ = "knowledge_sources"
    __table_args__ = (
        UniqueConstraint("knowledge_base_id", "connection_id", name="uq_knowledge_source_connection"),
        Index("ix_knowledge_sources_due", "status", "paused", "next_sync_at"),
        Index("ix_knowledge_sources_access_due", "status", "next_access_check_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    knowledge_base_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_bases.id", ondelete="CASCADE"), nullable=False, index=True
    )
    connection_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_connections.id"), nullable=False, index=True
    )
    config_generation: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    access_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    paused: Mapped[bool] = mapped_column(nullable=False, default=False)
    access_status: Mapped[str] = mapped_column(String(32), nullable=False, default="allowed")
    active_job_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    next_sync_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_access_check_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_content_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_content_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_reconciled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error_code: Mapped[str | None] = mapped_column(String(96))
    last_error_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    counts_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    disconnected_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class KnowledgeSourceRoot(Base):
    __tablename__ = "knowledge_source_roots"
    __table_args__ = (
        UniqueConstraint("source_id", "remote_file_id", name="uq_knowledge_source_root"),
        Index("ix_knowledge_source_roots_generation", "source_id", "config_generation"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    source_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_sources.id", ondelete="CASCADE"), nullable=False
    )
    remote_file_id: Mapped[str] = mapped_column(String(2048), nullable=False)
    root_kind: Mapped[str] = mapped_column(String(24), nullable=False)
    drive_id: Mapped[str | None] = mapped_column(String(255))
    recursive: Mapped[bool] = mapped_column(nullable=False, default=True)
    display_name: Mapped[str | None] = mapped_column(String(512))
    config_generation: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    removed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class KnowledgeSourceExclusion(Base):
    __tablename__ = "knowledge_source_exclusions"

    source_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_sources.id", ondelete="CASCADE"), primary_key=True
    )
    remote_file_id: Mapped[str] = mapped_column(String(2048), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    reason: Mapped[str] = mapped_column(String(64), nullable=False, default="owner_excluded")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class KnowledgeSourceCursor(Base):
    __tablename__ = "knowledge_source_cursors"
    __table_args__ = (
        UniqueConstraint("source_id", "corpus_key", name="uq_knowledge_source_cursor"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    source_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_sources.id", ondelete="CASCADE"), nullable=False
    )
    corpus_key: Mapped[str] = mapped_column(String(255), nullable=False)
    committed_page_token: Mapped[str | None] = mapped_column(Text)
    last_drained_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class KnowledgeSourceDocument(Base):
    __tablename__ = "knowledge_source_documents"
    __table_args__ = (
        CheckConstraint(_SCOPE, name="ck_knowledge_source_docs_scope"),
        UniqueConstraint("source_id", "remote_file_id", name="uq_knowledge_source_remote_doc"),
        Index("ix_knowledge_source_docs_base_access", "knowledge_base_id", "availability"),
        Index("ix_knowledge_source_docs_receipts", "source_id", "access_valid_until"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    knowledge_base_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    workflow_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    source_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("knowledge_sources.id"), nullable=True, index=True
    )
    origin_kind: Mapped[str] = mapped_column(String(32), nullable=False, default="provider")
    remote_file_id: Mapped[str | None] = mapped_column(String(2048))
    current_observed_version: Mapped[str | None] = mapped_column(String(512))
    parent_ids_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    root_ids_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    drive_id: Mapped[str | None] = mapped_column(String(255))
    last_access_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    access_valid_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    current_access_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    availability: Mapped[str] = mapped_column(String(32), nullable=False, default="available")
    denied_through_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    denial_reason: Mapped[str | None] = mapped_column(String(96))
    denied_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class KnowledgeDocumentVersion(Base):
    __tablename__ = "knowledge_document_versions"
    __table_args__ = (
        CheckConstraint(_SCOPE, name="ck_knowledge_document_versions_scope"),
        UniqueConstraint(
            "source_document_id", "source_access_epoch", "document_access_epoch",
            "content_hash", "metadata_hash", "processing_profile_hash",
            name="uq_knowledge_document_version_identity",
        ),
        Index("ix_knowledge_document_versions_doc", "source_document_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    knowledge_base_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    workflow_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    source_document_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_source_documents.id", ondelete="CASCADE"), nullable=False
    )
    source_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    source_access_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    document_access_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    provider_version: Mapped[str | None] = mapped_column(String(512))
    provider_modified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    metadata_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    processing_profile_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    representation_mime: Mapped[str] = mapped_column(String(128), nullable=False)
    display_name: Mapped[str] = mapped_column(String(512), nullable=False)
    source_url: Mapped[str | None] = mapped_column(String(2048))
    tags_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    parser_version: Mapped[str] = mapped_column(String(32), nullable=False, default="documents_v1")
    chunker_version: Mapped[str] = mapped_column(String(32), nullable=False, default="retrieval_v1")
    chunk_settings_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    embedding_profile_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    chunk_count: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    sealed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class KnowledgeRevisionChunk(Base):
    """Immutable content owned by exactly one document version."""
    __tablename__ = "knowledge_revision_chunks"
    __table_args__ = (
        UniqueConstraint("document_version_id", "chunk_index", name="uq_knowledge_revision_chunk"),
        Index("ix_knowledge_revision_chunks_version", "document_version_id", "id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    knowledge_base_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    workflow_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    document_version_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_document_versions.id", ondelete="CASCADE"), nullable=False
    )
    chunk_index: Mapped[int] = mapped_column(Integer, nullable=False)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    embedding: Mapped[list | None] = mapped_column(JSONType)
    chunk_start: Mapped[int] = mapped_column(Integer, nullable=False)
    chunk_end: Mapped[int] = mapped_column(Integer, nullable=False)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    embedding_profile_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class KnowledgeRevision(Base):
    __tablename__ = "knowledge_revisions"
    __table_args__ = (
        CheckConstraint(_SCOPE, name="ck_knowledge_revisions_scope"),
        UniqueConstraint("knowledge_base_id", "sequence", name="uq_knowledge_library_revision_sequence"),
        UniqueConstraint("workflow_id", "sequence", name="uq_knowledge_workflow_revision_sequence"),
        Index("ix_knowledge_revisions_library", "knowledge_base_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    knowledge_base_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    workflow_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    sequence: Mapped[int] = mapped_column(Integer, nullable=False)
    parent_revision_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    settings_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    parser_version: Mapped[str] = mapped_column(String(32), nullable=False, default="documents_v1")
    chunker_version: Mapped[str] = mapped_column(String(32), nullable=False, default="retrieval_v1")
    embedding_profile_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    member_count: Mapped[int] = mapped_column(Integer, nullable=False)
    chunk_count: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    sealed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    origin_job_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)


class KnowledgeRevisionMember(Base):
    __tablename__ = "knowledge_revision_members"
    __table_args__ = (
        UniqueConstraint("revision_id", "ordinal", name="uq_knowledge_revision_member_ordinal"),
        Index("ix_knowledge_revision_members_version", "document_version_id", "revision_id"),
    )

    revision_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_revisions.id", ondelete="CASCADE"), primary_key=True
    )
    source_document_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_source_documents.id"), primary_key=True
    )
    document_version_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_document_versions.id"), nullable=False
    )
    ordinal: Mapped[int] = mapped_column(Integer, nullable=False)


class KnowledgeRevisionPointer(Base):
    """New active-pointer seam, independent of parent-owned legacy models."""
    __tablename__ = "knowledge_revision_pointers"
    __table_args__ = (CheckConstraint(_SCOPE, name="ck_knowledge_revision_pointers_scope"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    knowledge_base_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, unique=True)
    workflow_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, unique=True)
    active_revision_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("knowledge_revisions.id"), nullable=True
    )
    activation_generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    access_generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class KnowledgeAccessDenial(Base):
    __tablename__ = "knowledge_access_denials"
    __table_args__ = (
        CheckConstraint(_SCOPE, name="ck_knowledge_access_denials_scope"),
        CheckConstraint(
            "(source_id IS NOT NULL AND source_document_id IS NULL) OR "
            "(source_id IS NULL AND source_document_id IS NOT NULL)",
            name="ck_knowledge_access_denials_target",
        ),
        Index(
            "ix_knowledge_access_denials_library",
            "knowledge_base_id", "source_id", "source_document_id", "observed_at",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    knowledge_base_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    workflow_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    source_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    source_document_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    through_source_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    through_document_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    reason: Mapped[str] = mapped_column(String(96), nullable=False)
    observed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class KnowledgeSyncState(Base):
    """Connector-owned status/cancellation; shared jobs retain generic status."""
    __tablename__ = "knowledge_sync_states"
    __table_args__ = (
        UniqueConstraint("source_id", "idempotency_key", name="uq_knowledge_sync_idempotency"),
        Index("ix_knowledge_sync_states_source", "source_id", "started_at"),
    )

    job_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("background_jobs.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    source_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_sources.id", ondelete="CASCADE"), nullable=False
    )
    mode: Mapped[str] = mapped_column(String(24), nullable=False)
    phase: Mapped[str] = mapped_column(String(32), nullable=False, default="queued")
    expected_config_generation: Mapped[int] = mapped_column(Integer, nullable=False)
    expected_credential_generation: Mapped[int] = mapped_column(Integer, nullable=False)
    expected_source_epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    idempotency_key: Mapped[str | None] = mapped_column(String(255))
    request_hash: Mapped[str | None] = mapped_column(String(64))
    counts_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    revision_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    error_code: Mapped[str | None] = mapped_column(String(96))
    cancel_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
