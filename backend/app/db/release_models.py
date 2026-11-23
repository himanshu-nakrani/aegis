"""Quality-gated release artifacts and their durable case evidence.

This module is registered alongside ``app.db.models`` by application/migration
integration.  The foreign keys deliberately reference existing core tables,
but no core model is subclassed or modified here.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    CheckConstraint, DateTime, Float, ForeignKey, Index, Integer, String, Text,
    UniqueConstraint, Uuid, func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.database import Base
from app.db.models import JSONType


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class ExecutionManifest(Base):
    __tablename__ = "execution_manifests"
    __table_args__ = (
        Index("ix_execution_manifests_owner_workflow_created", "user_id", "workflow_id", "created_at"),
        UniqueConstraint("workflow_version_id", "content_hash", "runtime_fingerprint", name="uq_execution_manifest_identity"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    workflow_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False)
    workflow_version_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False)
    schema_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    graph_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    content_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    dependency_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    runtime_fingerprint: Mapped[str] = mapped_column(String(71), nullable=False)
    resolved_graph_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    dependencies_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    sealed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class EvaluationSnapshot(Base):
    __tablename__ = "evaluation_snapshots"
    __table_args__ = (
        UniqueConstraint("user_id", "workflow_id", "content_hash", name="uq_evaluation_snapshot_content"),
        Index("ix_evaluation_snapshots_owner_workflow", "user_id", "workflow_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    workflow_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False)
    dataset_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("datasets.id", ondelete="RESTRICT"), nullable=False)
    dataset_revision: Mapped[int] = mapped_column(Integer, nullable=False)
    evaluator_config_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    evaluator_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    content_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    item_count: Mapped[int] = mapped_column(Integer, nullable=False)
    content_erased_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    sealed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)

    items: Mapped[list["EvaluationSnapshotItem"]] = relationship(
        back_populates="snapshot", cascade="all, delete-orphan", order_by="EvaluationSnapshotItem.ordinal"
    )


class EvaluationSnapshotItem(Base):
    __tablename__ = "evaluation_snapshot_items"
    __table_args__ = (
        UniqueConstraint("snapshot_id", "ordinal", name="uq_evaluation_snapshot_item_ordinal"),
        Index("ix_evaluation_snapshot_items_dataset_item", "dataset_item_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    snapshot_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("evaluation_snapshots.id", ondelete="CASCADE"), nullable=False)
    ordinal: Mapped[int] = mapped_column(Integer, nullable=False)
    dataset_item_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, ForeignKey("dataset_items.id", ondelete="SET NULL"))
    source_run_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, ForeignKey("workflow_runs.id", ondelete="SET NULL"))
    origin: Mapped[str] = mapped_column(String(32), nullable=False, default="dataset")
    input_text: Mapped[str] = mapped_column(Text, nullable=False)
    expected_output: Mapped[str | None] = mapped_column(Text)
    expected_output_source: Mapped[str | None] = mapped_column(String(32))
    tags_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    session_context_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    memory_context_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    provenance_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    content_hash: Mapped[str] = mapped_column(String(71), nullable=False)

    snapshot: Mapped[EvaluationSnapshot] = relationship(back_populates="items")


class ReleasePolicy(Base):
    __tablename__ = "release_policies"
    __table_args__ = (
        UniqueConstraint("workflow_id", name="uq_release_policies_workflow"),
        CheckConstraint("revision >= 1", name="ck_release_policies_revision"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    workflow_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    dataset_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("datasets.id", ondelete="RESTRICT"), nullable=False)
    evaluator_config_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    thresholds_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    execution_safety_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    budget_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    max_age_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=86400)
    config_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    created_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow, server_default=func.now())
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ReleaseCheck(Base):
    __tablename__ = "release_checks"
    __table_args__ = (
        UniqueConstraint("user_id", "workflow_id", "idempotency_key", name="uq_release_check_idempotency"),
        Index("ix_release_checks_workflow_created", "workflow_id", "created_at"),
        CheckConstraint("status IN ('queued','running','passed','failed','inconclusive','cancelled')", name="ck_release_checks_status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    workflow_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False)
    candidate_version_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False)
    baseline_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"))
    candidate_manifest_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("execution_manifests.id", ondelete="RESTRICT"), nullable=False)
    baseline_manifest_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, ForeignKey("execution_manifests.id", ondelete="RESTRICT"))
    evaluation_snapshot_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("evaluation_snapshots.id", ondelete="RESTRICT"), nullable=False)
    experiment_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("experiments.id", ondelete="RESTRICT"), nullable=False)
    captured_publication_generation: Mapped[int] = mapped_column(Integer, nullable=False)
    captured_release_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    policy_revision: Mapped[int] = mapped_column(Integer, nullable=False)
    policy_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    policy_snapshot_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    baseline_execution: Mapped[str] = mapped_column(String(32), nullable=False, default="required")
    baseline_unavailability_code: Mapped[str | None] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="queued")
    summary_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    request_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    idempotency_key: Mapped[str] = mapped_column(String(128), nullable=False)
    job_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, ForeignKey("background_jobs.id", ondelete="SET NULL"), nullable=True)
    cancel_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    published_release_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    job = relationship("BackgroundJob", foreign_keys=[job_id])


class ExperimentCaseResult(Base):
    __tablename__ = "experiment_case_results"
    __table_args__ = (
        UniqueConstraint("experiment_id", "snapshot_item_id", "arm", "attempt", name="uq_experiment_case_attempt"),
        Index("ix_experiment_case_results_pagination", "experiment_id", "snapshot_item_id", "arm"),
        CheckConstraint("arm IN ('candidate','baseline')", name="ck_experiment_case_arm"),
        CheckConstraint("outcome IN ('pending','completed','failed','incomplete','not_applicable','not_run_unavailable','cancelled')", name="ck_experiment_case_outcome"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    experiment_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("experiments.id", ondelete="CASCADE"), nullable=False)
    snapshot_item_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("evaluation_snapshot_items.id", ondelete="RESTRICT"), nullable=False)
    arm: Mapped[str] = mapped_column(String(16), nullable=False)
    attempt: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    run_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, ForeignKey("workflow_runs.id", ondelete="SET NULL"))
    accepted_attempt: Mapped[bool] = mapped_column(nullable=False, default=True)
    outcome: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    execution_success: Mapped[bool | None] = mapped_column()
    output_text: Mapped[str | None] = mapped_column(Text)
    incomplete_reason: Mapped[str | None] = mapped_column(String(96))
    evaluation_status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    evaluator_results_json: Mapped[list] = mapped_column(JSONType, nullable=False, default=list)
    aggregate_score: Mapped[float | None] = mapped_column(Float)
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    total_tokens: Mapped[int | None] = mapped_column(Integer)
    cost_usd: Mapped[float | None] = mapped_column(Float)
    pricing_status: Mapped[str | None] = mapped_column(String(32))
    dispatch_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    error_code: Mapped[str | None] = mapped_column(String(64))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class WorkflowRelease(Base):
    __tablename__ = "workflow_releases"
    __table_args__ = (
        UniqueConstraint("workflow_id", "publication_generation", name="uq_workflow_release_generation"),
        UniqueConstraint("release_check_id", name="uq_workflow_release_check"),
        Index("ix_workflow_releases_workflow_created", "workflow_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    workflow_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False)
    workflow_version_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False)
    execution_manifest_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("execution_manifests.id", ondelete="RESTRICT"), nullable=False)
    release_check_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("release_checks.id", ondelete="RESTRICT"), nullable=False)
    policy_snapshot_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    policy_hash: Mapped[str] = mapped_column(String(71), nullable=False)
    publication_generation: Mapped[int] = mapped_column(Integer, nullable=False)
    created_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
