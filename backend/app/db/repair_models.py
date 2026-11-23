"""Persistence for human-directed run repair.

Kept separate from the core models module so the shared draft/evidence migration
can land independently. Parent integration imports this module alongside
``app.db.models`` before create_all/migration autogeneration and exposes the
classes there only if desired; repair code always uses these canonical rows.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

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


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class RunRepair(Base):
    __tablename__ = "run_repairs"
    __table_args__ = (
        Index("ix_run_repairs_user_updated", "user_id", "updated_at"),
        Index("ix_run_repairs_workflow_state_updated", "workflow_id", "state", "updated_at"),
        Index("ix_run_repairs_source_run", "source_run_id"),
        Index("ix_run_repairs_expires", "expires_at"),
        CheckConstraint(
            "state IN ('context_required','context_ready','diagnosis_queued',"
            "'diagnosing','proposal_ready','diagnosis_only','diagnosis_failed',"
            "'candidate_ready','validation_queued','validating','results_ready',"
            "'cancelling','cancelled','adopted','blocked','expired')",
            name="ck_run_repairs_state",
        ),
        CheckConstraint(
            "adoption_mode IS NULL OR adoption_mode IN ('validated','unvalidated')",
            name="ck_run_repairs_adoption_mode",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    workflow_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False
    )
    source_run_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("workflow_runs.id", ondelete="SET NULL"), nullable=True
    )
    source_summary_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    base_version_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False
    )
    base_graph_hash: Mapped[str] = mapped_column(String(72), nullable=False)
    base_draft_revision: Mapped[int] = mapped_column(Integer, nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    state: Mapped[str] = mapped_column(String(32), nullable=False, default="context_required")
    active_context_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    active_proposal_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    candidate_version_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=True
    )
    selected_validation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    diagnosis_job_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    pending_manifest_json: Mapped[dict | None] = mapped_column(JSONType, nullable=True)
    cancel_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    adopted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    adoption_mode: Mapped[str | None] = mapped_column(String(16), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow, server_default=func.now()
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class RunRepairContext(Base):
    __tablename__ = "run_repair_contexts"
    __table_args__ = (
        UniqueConstraint("repair_id", "ordinal", name="uq_run_repair_context_ordinal"),
        Index("ix_run_repair_contexts_repair_created", "repair_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    repair_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("run_repairs.id", ondelete="CASCADE"), nullable=False
    )
    ordinal: Mapped[int] = mapped_column(Integer, nullable=False)
    context_hash: Mapped[str] = mapped_column(String(72), nullable=False)
    redacted_bundle_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    evidence_index_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    omissions_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    source_permission_refs_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    provider: Mapped[str] = mapped_column(String(32), nullable=False)
    model: Mapped[str] = mapped_column(String(255), nullable=False)
    consent_json: Mapped[dict | None] = mapped_column(JSONType, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    content_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class RunRepairProposal(Base):
    __tablename__ = "run_repair_proposals"
    __table_args__ = (
        UniqueConstraint("repair_id", "ordinal", name="uq_run_repair_proposal_ordinal"),
        CheckConstraint("origin IN ('assistant','manual')", name="ck_run_repair_proposal_origin"),
        Index("ix_run_repair_proposals_repair_created", "repair_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    repair_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("run_repairs.id", ondelete="CASCADE"), nullable=False
    )
    context_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("run_repair_contexts.id", ondelete="SET NULL"), nullable=True
    )
    source_proposal_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    ordinal: Mapped[int] = mapped_column(Integer, nullable=False)
    base_version_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False
    )
    base_graph_hash: Mapped[str] = mapped_column(String(72), nullable=False)
    origin: Mapped[str] = mapped_column(String(16), nullable=False)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    diagnosis_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    proposed_graph_json: Mapped[dict | None] = mapped_column(JSONType, nullable=True)
    proposed_graph_hash: Mapped[str | None] = mapped_column(String(72), nullable=True)
    diff_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    evidence_refs_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    dependency_diff_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    validation_errors_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class RunRepairValidation(Base):
    __tablename__ = "run_repair_validations"
    __table_args__ = (
        UniqueConstraint("experiment_id", name="uq_run_repair_validation_experiment"),
        Index("ix_run_repair_validations_repair_created", "repair_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    repair_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("run_repairs.id", ondelete="CASCADE"), nullable=False
    )
    candidate_version_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False
    )
    base_manifest_id: Mapped[str] = mapped_column(String(128), nullable=False)
    candidate_manifest_id: Mapped[str] = mapped_column(String(128), nullable=False)
    evaluation_snapshot_id: Mapped[str] = mapped_column(String(128), nullable=False)
    experiment_id: Mapped[str] = mapped_column(String(128), nullable=False)
    base_draft_revision: Mapped[int] = mapped_column(Integer, nullable=False)
    decision_policy_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    decision_policy_hash: Mapped[str] = mapped_column(String(72), nullable=False)
    focal_case_id: Mapped[str] = mapped_column(String(128), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class RunRepairOperation(Base):
    __tablename__ = "run_repair_operations"
    __table_args__ = (
        UniqueConstraint(
            "user_id", "operation", "idempotency_key",
            name="uq_run_repair_operation_key",
        ),
        Index("ix_run_repair_operations_expires", "expires_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    repair_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    operation: Mapped[str] = mapped_column(String(48), nullable=False)
    idempotency_key: Mapped[str] = mapped_column(String(128), nullable=False)
    payload_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    result_resource_ids_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    http_status: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
