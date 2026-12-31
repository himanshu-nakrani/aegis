"""Local roadmap addenda on top of the remote 038-042 schema.

Revision ID: 043_roadmap_completion_addenda
Revises: 042_slack_event_receipts

Databases already stamped with the old local ``038_roadmap_completion`` or
``039_dataset_case_ordinals`` revision IDs cannot transparently follow this
renamed linear chain. They need an explicit, backed-up upgrade/stamp procedure
that first applies remote 038-042 and validates the old local data, or a
rebuild. Blindly stamping either new revision ID is unsafe: an old local 039
database could appear current while missing remote 038-042, and a remote
database could skip these addenda.

The legacy pointer/chunk copy is irreversible. Downgrade removes the 043
schema addenda but does not recreate retired legacy tables, restore dropped
legacy rows, or undo revisions minted by ``backfill_all``. Canonical owner
pointers and version-owned documents are therefore retained on downgrade.
The relocated ``backfill_all`` runs even when neither legacy table exists: it
can mint ``legacy_import`` revisions for editable rows and recompute their
embeddings through the configured embedding provider. Vector indexing is
best-effort through the configured store; copied JSON embeddings remain the
source of truth and retrieval fallback if indexing is unavailable. Identical
canonical chunk duplicates keep the canonical row ID and timestamps;
conflicting content, cross-scope rows, orphans, and ID collisions abort the
migration instead of being discarded.
"""

from typing import Sequence, Union
from uuid import UUID

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "043_roadmap_completion_addenda"
down_revision: Union[str, Sequence[str], None] = "042_slack_event_receipts"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _json():
    """Migration-local equivalent of the canonical JSONType."""
    return sa.JSON().with_variant(JSONB(), "postgresql")


def _add_column(
    table_name: str,
    name: str,
    type_: sa.types.TypeEngine,
    *,
    nullable: bool = True,
    server_default=None,
    temporary_default=None,
    foreign_key: str | None = None,
    ondelete: str | None = None,
) -> None:
    """Add a column, removing any temporary backfill default afterwards."""
    args = [name, type_]
    if foreign_key is not None:
        args.append(
            sa.ForeignKey(
                foreign_key,
                ondelete=ondelete,
                name=f"fk_{table_name}_{name}",
            )
        )
    if not nullable and server_default is None:
        if temporary_default is None:
            raise ValueError(f"{table_name}.{name} needs a temporary backfill default")
        column = sa.Column(*args, nullable=False, server_default=temporary_default)
        if foreign_key is not None:
            with op.batch_alter_table(table_name) as batch:
                batch.add_column(column)
        else:
            op.add_column(table_name, column)
        with op.batch_alter_table(table_name) as batch:
            batch.alter_column(
                name,
                existing_type=type_,
                existing_nullable=False,
                server_default=None,
            )
        return
    column = sa.Column(*args, nullable=nullable, server_default=server_default)
    if foreign_key is not None:
        # SQLite cannot ADD CONSTRAINT separately; batch mode emits the column
        # and its foreign key together while preserving the remote constraints.
        with op.batch_alter_table(table_name) as batch:
            batch.add_column(column)
    else:
        op.add_column(table_name, column)


def _add_core_columns() -> None:
    # Remote 038 already owns draft/version kind, credential/dataset generations,
    # and every background-job leasing column; none of those are repeated here.
    op.add_column("workflows", sa.Column("published_release_id", sa.Uuid(), nullable=True))
    _add_column(
        "workflows",
        "publication_generation",
        sa.Integer(),
        nullable=False,
        temporary_default="0",
    )
    op.add_column("workflow_versions", sa.Column("provenance_json", _json(), nullable=True))
    op.add_column("workflow_runs", sa.Column("execution_manifest_id", sa.Uuid(), nullable=True))
    op.add_column("workflow_runs", sa.Column("release_id", sa.Uuid(), nullable=True))
    _add_column(
        "experiments",
        "purpose",
        sa.String(32),
        nullable=False,
        temporary_default="analysis",
    )
    op.add_column("experiments", sa.Column("options_json", _json(), nullable=True))
    op.add_column("experiments", sa.Column("execution_safety_json", _json(), nullable=True))
    op.add_column("experiments", sa.Column("evaluation_snapshot_id", sa.Uuid(), nullable=True))
    op.add_column("experiments", sa.Column("candidate_manifest_id", sa.Uuid(), nullable=True))
    op.add_column("experiments", sa.Column("baseline_manifest_id", sa.Uuid(), nullable=True))


def _add_snapshot_item_foreign_key(bind) -> None:
    items = sa.table(
        "evaluation_snapshot_items",
        sa.column("id", sa.Uuid()),
        sa.column("snapshot_id", sa.Uuid()),
    )
    snapshots = sa.table("evaluation_snapshots", sa.column("id", sa.Uuid()))
    orphan = bind.execute(
        sa.select(items.c.id, items.c.snapshot_id)
        .select_from(items.outerjoin(snapshots, snapshots.c.id == items.c.snapshot_id))
        .where(snapshots.c.id.is_(None))
        .limit(1)
    ).first()
    if orphan is not None:
        raise RuntimeError(
            f"Cannot add snapshot FK: evaluation snapshot item {orphan.id} "
            f"references orphaned snapshot {orphan.snapshot_id}"
        )
    with op.batch_alter_table("evaluation_snapshot_items") as batch:
        batch.create_foreign_key(
            "fk_evaluation_snapshot_items_snapshot_id",
            "evaluation_snapshots",
            ["snapshot_id"],
            ["id"],
            ondelete="CASCADE",
        )


def _add_shared_columns() -> None:
    """Add only local fields to tables explicitly created by remote 038/039."""
    _add_column("execution_manifests", "schema_version", sa.Integer(), nullable=False, temporary_default="1")
    _add_column("execution_manifests", "dependency_hash", sa.String(71))
    _add_column("execution_manifests", "runtime_fingerprint", sa.String(71))
    _add_column("execution_manifests", "dependencies_json", _json(), nullable=False, temporary_default="{}")
    _add_column(
        "execution_manifests",
        "sealed_at",
        sa.DateTime(timezone=True),
        nullable=False,
        server_default=sa.func.now(),
    )

    _add_column("evaluation_snapshots", "evaluator_config_json", _json())
    _add_column("evaluation_snapshots", "evaluator_hash", sa.String(71))
    _add_column("evaluation_snapshots", "content_erased_at", sa.DateTime(timezone=True))
    _add_column(
        "evaluation_snapshots",
        "sealed_at",
        sa.DateTime(timezone=True),
        nullable=False,
        server_default=sa.func.now(),
    )

    _add_column(
        "evaluation_snapshot_items",
        "dataset_item_id",
        sa.Uuid(),
        foreign_key="dataset_items.id",
        ondelete="SET NULL",
    )
    _add_column("evaluation_snapshot_items", "expected_output_source", sa.String(32))
    _add_column("evaluation_snapshot_items", "tags_json", _json(), nullable=False, temporary_default="{}")
    _add_column("evaluation_snapshot_items", "session_context_json", _json(), nullable=False, temporary_default="[]")
    _add_column("evaluation_snapshot_items", "memory_context_json", _json(), nullable=False, temporary_default="{}")
    _add_column("evaluation_snapshot_items", "provenance_json", _json(), nullable=False, temporary_default="{}")

    _add_column("run_repairs", "source_summary_json", _json(), nullable=False, temporary_default="{}")
    _add_column("run_repairs", "active_context_id", sa.Uuid())
    _add_column("run_repairs", "active_proposal_id", sa.Uuid())
    _add_column("run_repairs", "selected_validation_id", sa.Uuid())
    _add_column("run_repairs", "diagnosis_job_id", sa.Uuid())
    _add_column("run_repairs", "pending_manifest_json", _json())
    _add_column("run_repairs", "cancel_requested_at", sa.DateTime(timezone=True))
    _add_column("run_repairs", "expires_at", sa.DateTime(timezone=True))

    _add_column("run_repair_contexts", "context_hash", sa.String(72))
    _add_column("run_repair_contexts", "evidence_index_json", _json(), nullable=False, temporary_default="[]")
    _add_column("run_repair_contexts", "omissions_json", _json(), nullable=False, temporary_default="[]")
    _add_column("run_repair_contexts", "source_permission_refs_json", _json(), nullable=False, temporary_default="[]")
    _add_column("run_repair_contexts", "provider", sa.String(32))
    _add_column("run_repair_contexts", "model", sa.String(255))
    _add_column("run_repair_contexts", "content_expires_at", sa.DateTime(timezone=True))
    _add_column("run_repair_contexts", "revoked_at", sa.DateTime(timezone=True))

    _add_column(
        "run_repair_proposals",
        "context_id",
        sa.Uuid(),
        foreign_key="run_repair_contexts.id",
        ondelete="SET NULL",
    )
    _add_column("run_repair_proposals", "source_proposal_id", sa.Uuid())
    _add_column(
        "run_repair_proposals",
        "base_version_id",
        sa.Uuid(),
        foreign_key="workflow_versions.id",
        ondelete="RESTRICT",
    )
    _add_column("run_repair_proposals", "base_graph_hash", sa.String(72))
    _add_column("run_repair_proposals", "note", sa.Text())
    _add_column("run_repair_proposals", "diff_json", _json(), nullable=False, temporary_default="{}")
    _add_column("run_repair_proposals", "evidence_refs_json", _json(), nullable=False, temporary_default="[]")
    _add_column("run_repair_proposals", "dependency_diff_json", _json(), nullable=False, temporary_default="{}")
    _add_column("run_repair_proposals", "validation_errors_json", _json(), nullable=False, temporary_default="[]")

    # In particular, experiment_id is a nullable Uuid, not the old local string.
    _add_column("run_repair_validations", "experiment_id", sa.Uuid(), nullable=True)
    _add_column("run_repair_validations", "base_draft_revision", sa.Integer())
    _add_column("run_repair_validations", "decision_policy_json", _json())
    _add_column("run_repair_validations", "decision_policy_hash", sa.String(72))
    _add_column("run_repair_validations", "focal_case_id", sa.String(128))

    _add_column("knowledge_connections", "scopes_json", _json(), nullable=False, temporary_default="[]")
    _add_column("knowledge_connections", "access_expires_at", sa.DateTime(timezone=True))
    _add_column("knowledge_connections", "refresh_expires_at", sa.DateTime(timezone=True))
    _add_column("knowledge_connections", "last_auth_error_code", sa.String(96))
    _add_column(
        "knowledge_connections",
        "updated_at",
        sa.DateTime(timezone=True),
        nullable=False,
        server_default=sa.func.now(),
    )

    _add_column(
        "knowledge_oauth_attempts",
        "reconnect_connection_id",
        sa.Uuid(),
        foreign_key="knowledge_connections.id",
    )
    _add_column("knowledge_oauth_attempts", "initiator_key_hash", sa.String(64))
    _add_column("knowledge_oauth_attempts", "nonce_hash", sa.String(64))
    _add_column("knowledge_oauth_attempts", "encrypted_verifier", sa.Text())
    _add_column("knowledge_oauth_attempts", "encrypted_pending_tokens", sa.Text())
    _add_column("knowledge_oauth_attempts", "result_json", _json())

    _add_column("knowledge_sources", "config_generation", sa.Integer(), nullable=False, temporary_default="1")
    _add_column("knowledge_sources", "access_epoch", sa.Integer(), nullable=False, temporary_default="1")
    _add_column("knowledge_sources", "access_status", sa.String(32), nullable=False, temporary_default="allowed")
    _add_column("knowledge_sources", "active_job_id", sa.Uuid())
    _add_column("knowledge_sources", "next_sync_at", sa.DateTime(timezone=True))
    _add_column("knowledge_sources", "next_access_check_at", sa.DateTime(timezone=True))
    _add_column("knowledge_sources", "last_attempt_at", sa.DateTime(timezone=True))
    _add_column("knowledge_sources", "last_content_checked_at", sa.DateTime(timezone=True))
    _add_column("knowledge_sources", "last_content_changed_at", sa.DateTime(timezone=True))
    _add_column("knowledge_sources", "last_reconciled_at", sa.DateTime(timezone=True))
    _add_column("knowledge_sources", "last_error_at", sa.DateTime(timezone=True))
    _add_column("knowledge_sources", "counts_json", _json(), nullable=False, temporary_default="{}")
    _add_column("knowledge_sources", "disconnected_at", sa.DateTime(timezone=True))

    _add_column("knowledge_source_roots", "drive_id", sa.String(255))
    _add_column("knowledge_source_roots", "config_generation", sa.Integer(), nullable=False, temporary_default="1")
    _add_column("knowledge_source_roots", "removed_at", sa.DateTime(timezone=True))

    _add_column("knowledge_source_documents", "current_observed_version", sa.String(512))
    _add_column("knowledge_source_documents", "parent_ids_json", _json(), nullable=False, temporary_default="[]")
    _add_column("knowledge_source_documents", "root_ids_json", _json(), nullable=False, temporary_default="[]")
    _add_column("knowledge_source_documents", "drive_id", sa.String(255))
    _add_column("knowledge_source_documents", "last_access_checked_at", sa.DateTime(timezone=True))
    _add_column("knowledge_source_documents", "access_valid_until", sa.DateTime(timezone=True))
    _add_column("knowledge_source_documents", "current_access_epoch", sa.Integer(), nullable=False, temporary_default="1")
    _add_column("knowledge_source_documents", "denied_through_epoch", sa.Integer(), nullable=False, temporary_default="0")
    _add_column("knowledge_source_documents", "denied_at", sa.DateTime(timezone=True))

    _add_column("knowledge_document_versions", "source_id", sa.Uuid())
    _add_column("knowledge_document_versions", "source_access_epoch", sa.Integer(), nullable=False, temporary_default="1")
    _add_column("knowledge_document_versions", "document_access_epoch", sa.Integer(), nullable=False, temporary_default="1")
    _add_column("knowledge_document_versions", "provider_version", sa.String(512))
    _add_column("knowledge_document_versions", "provider_modified_at", sa.DateTime(timezone=True))
    _add_column("knowledge_document_versions", "metadata_hash", sa.String(64))
    _add_column("knowledge_document_versions", "processing_profile_hash", sa.String(64))
    _add_column("knowledge_document_versions", "representation_mime", sa.String(128))
    _add_column("knowledge_document_versions", "tags_json", _json(), nullable=False, temporary_default="[]")
    _add_column("knowledge_document_versions", "parser_version", sa.String(32), nullable=False, temporary_default="documents_v1")
    _add_column("knowledge_document_versions", "chunker_version", sa.String(32), nullable=False, temporary_default="retrieval_v1")
    _add_column("knowledge_document_versions", "chunk_settings_json", _json(), nullable=False, temporary_default="{}")
    op.create_index(
        "ix_knowledge_document_versions_source_id",
        "knowledge_document_versions",
        ["source_id"],
    )

    _add_column("knowledge_revisions", "parser_version", sa.String(32), nullable=False, temporary_default="documents_v1")
    _add_column("knowledge_revisions", "chunker_version", sa.String(32), nullable=False, temporary_default="retrieval_v1")
    _add_column("knowledge_revisions", "origin_job_id", sa.Uuid())

    _add_column("knowledge_access_denials", "source_id", sa.Uuid())
    _add_column("knowledge_access_denials", "through_source_epoch", sa.Integer(), nullable=False, temporary_default="0")
    _add_column("knowledge_access_denials", "through_document_epoch", sa.Integer(), nullable=False, temporary_default="0")

    # Remote 038 already created the canonical plural ordinal constraint names
    # for snapshot items, repair contexts, and repair proposals. Adding the old
    # singular local names here would create duplicate constraints.


def _create_local_tables() -> None:
    op.create_table(
        "release_policies",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("workflow_id", sa.Uuid(), sa.ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("dataset_id", sa.Uuid(), sa.ForeignKey("datasets.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("evaluator_config_json", _json(), nullable=False),
        sa.Column("thresholds_json", _json(), nullable=False),
        sa.Column("execution_safety_json", _json(), nullable=False),
        sa.Column("budget_json", _json(), nullable=False),
        sa.Column("max_age_seconds", sa.Integer(), nullable=False),
        sa.Column("config_hash", sa.String(71), nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("workflow_id", name="uq_release_policies_workflow"),
        sa.CheckConstraint("revision >= 1", name="ck_release_policies_revision"),
    )
    op.create_table(
        "release_checks",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), sa.ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False),
        sa.Column("candidate_version_id", sa.Uuid(), sa.ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("baseline_version_id", sa.Uuid(), sa.ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=True),
        sa.Column("candidate_manifest_id", sa.Uuid(), sa.ForeignKey("execution_manifests.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("baseline_manifest_id", sa.Uuid(), sa.ForeignKey("execution_manifests.id", ondelete="RESTRICT"), nullable=True),
        sa.Column("evaluation_snapshot_id", sa.Uuid(), sa.ForeignKey("evaluation_snapshots.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("experiment_id", sa.Uuid(), sa.ForeignKey("experiments.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("captured_publication_generation", sa.Integer(), nullable=False),
        sa.Column("captured_release_id", sa.Uuid(), nullable=True),
        sa.Column("policy_revision", sa.Integer(), nullable=False),
        sa.Column("policy_hash", sa.String(71), nullable=False),
        sa.Column("policy_snapshot_json", _json(), nullable=False),
        sa.Column("baseline_execution", sa.String(32), nullable=False),
        sa.Column("baseline_unavailability_code", sa.String(64), nullable=True),
        sa.Column("status", sa.String(32), nullable=False),
        sa.Column("summary_json", _json(), nullable=False),
        sa.Column("request_hash", sa.String(71), nullable=False),
        sa.Column("idempotency_key", sa.String(128), nullable=False),
        sa.Column("job_id", sa.Uuid(), sa.ForeignKey("background_jobs.id", ondelete="SET NULL"), nullable=True),
        sa.Column("cancel_requested_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("published_release_id", sa.Uuid(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("user_id", "workflow_id", "idempotency_key", name="uq_release_check_idempotency"),
        sa.CheckConstraint(
            "status IN ('queued','running','passed','failed','inconclusive','cancelled')",
            name="ck_release_checks_status",
        ),
    )
    op.create_index("ix_release_checks_workflow_created", "release_checks", ["workflow_id", "created_at"])
    op.create_table(
        "experiment_case_results",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("experiment_id", sa.Uuid(), sa.ForeignKey("experiments.id", ondelete="CASCADE"), nullable=False),
        sa.Column("snapshot_item_id", sa.Uuid(), sa.ForeignKey("evaluation_snapshot_items.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("arm", sa.String(16), nullable=False),
        sa.Column("attempt", sa.Integer(), nullable=False),
        sa.Column("run_id", sa.Uuid(), sa.ForeignKey("workflow_runs.id", ondelete="SET NULL"), nullable=True),
        sa.Column("accepted_attempt", sa.Boolean(), nullable=False),
        sa.Column("outcome", sa.String(32), nullable=False),
        sa.Column("execution_success", sa.Boolean(), nullable=True),
        sa.Column("output_text", sa.Text(), nullable=True),
        sa.Column("incomplete_reason", sa.String(96), nullable=True),
        sa.Column("evaluation_status", sa.String(32), nullable=False),
        sa.Column("evaluator_results_json", _json(), nullable=False),
        sa.Column("aggregate_score", sa.Float(), nullable=True),
        sa.Column("latency_ms", sa.Integer(), nullable=True),
        sa.Column("total_tokens", sa.Integer(), nullable=True),
        sa.Column("cost_usd", sa.Float(), nullable=True),
        sa.Column("pricing_status", sa.String(32), nullable=True),
        sa.Column("dispatch_order", sa.Integer(), nullable=False),
        sa.Column("error_code", sa.String(64), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("experiment_id", "snapshot_item_id", "arm", "attempt", name="uq_experiment_case_attempt"),
        sa.CheckConstraint("arm IN ('candidate','baseline')", name="ck_experiment_case_arm"),
        sa.CheckConstraint(
            "outcome IN ('pending','completed','failed','incomplete','not_applicable','not_run_unavailable','cancelled')",
            name="ck_experiment_case_outcome",
        ),
    )
    op.create_index(
        "ix_experiment_case_results_pagination",
        "experiment_case_results",
        ["experiment_id", "snapshot_item_id", "arm"],
    )
    op.create_table(
        "workflow_releases",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), sa.ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False),
        sa.Column("workflow_version_id", sa.Uuid(), sa.ForeignKey("workflow_versions.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("execution_manifest_id", sa.Uuid(), sa.ForeignKey("execution_manifests.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("release_check_id", sa.Uuid(), sa.ForeignKey("release_checks.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("policy_snapshot_json", _json(), nullable=False),
        sa.Column("policy_hash", sa.String(71), nullable=False),
        sa.Column("publication_generation", sa.Integer(), nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("workflow_id", "publication_generation", name="uq_workflow_release_generation"),
        sa.UniqueConstraint("release_check_id", name="uq_workflow_release_check"),
    )
    op.create_index("ix_workflow_releases_workflow_created", "workflow_releases", ["workflow_id", "created_at"])
    op.create_table(
        "run_repair_operations",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("repair_id", sa.Uuid(), nullable=True),
        sa.Column("operation", sa.String(48), nullable=False),
        sa.Column("idempotency_key", sa.String(128), nullable=False),
        sa.Column("payload_hash", sa.String(64), nullable=False),
        sa.Column("result_resource_ids_json", _json(), nullable=False),
        sa.Column("http_status", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("user_id", "operation", "idempotency_key", name="uq_run_repair_operation_key"),
    )
    op.create_index("ix_run_repair_operations_expires", "run_repair_operations", ["expires_at"])

    op.create_table(
        "knowledge_source_exclusions",
        sa.Column("source_id", sa.Uuid(), sa.ForeignKey("knowledge_sources.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("remote_file_id", sa.String(2048), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("reason", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_table(
        "knowledge_source_cursors",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("source_id", sa.Uuid(), sa.ForeignKey("knowledge_sources.id", ondelete="CASCADE"), nullable=False),
        sa.Column("corpus_key", sa.String(255), nullable=False),
        sa.Column("committed_page_token", sa.Text(), nullable=True),
        sa.Column("last_drained_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("source_id", "corpus_key", name="uq_knowledge_source_cursor"),
    )
    op.create_table(
        "knowledge_sync_states",
        sa.Column("job_id", sa.Uuid(), sa.ForeignKey("background_jobs.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("source_id", sa.Uuid(), sa.ForeignKey("knowledge_sources.id", ondelete="CASCADE"), nullable=False),
        sa.Column("mode", sa.String(24), nullable=False),
        sa.Column("phase", sa.String(32), nullable=False),
        sa.Column("expected_config_generation", sa.Integer(), nullable=False),
        sa.Column("expected_credential_generation", sa.Integer(), nullable=False),
        sa.Column("expected_source_epoch", sa.Integer(), nullable=False),
        sa.Column("idempotency_key", sa.String(255), nullable=True),
        sa.Column("request_hash", sa.String(64), nullable=True),
        sa.Column("counts_json", _json(), nullable=False),
        sa.Column("revision_id", sa.Uuid(), nullable=True),
        sa.Column("error_code", sa.String(96), nullable=True),
        sa.Column("cancel_requested_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("source_id", "idempotency_key", name="uq_knowledge_sync_idempotency"),
    )
    op.create_index("ix_knowledge_sync_states_source", "knowledge_sync_states", ["source_id", "started_at"])
    op.create_index("ix_knowledge_sync_states_user_id", "knowledge_sync_states", ["user_id"])

    op.create_table(
        "data_tables",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), sa.ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("workflow_id", "name", name="uq_data_tables_workflow_name"),
    )
    op.create_index("ix_data_tables_user_id", "data_tables", ["user_id"])
    op.create_index("ix_data_tables_workflow_id", "data_tables", ["workflow_id"])
    op.create_index("ix_data_tables_user_workflow", "data_tables", ["user_id", "workflow_id"])
    op.create_table(
        "data_table_rows",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("table_id", sa.Uuid(), sa.ForeignKey("data_tables.id", ondelete="CASCADE"), nullable=False),
        sa.Column("key", sa.String(256), nullable=False),
        sa.Column("data_json", _json(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("table_id", "key", name="uq_data_table_rows_table_key"),
    )
    op.create_index("ix_data_table_rows_table_id", "data_table_rows", ["table_id"])
    op.create_index("ix_data_table_rows_table_updated", "data_table_rows", ["table_id", "updated_at"])

    op.create_table(
        "community_plugins",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("publisher_id", sa.Uuid(), nullable=False),
        sa.Column("slug", sa.String(64), nullable=False),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("publisher", sa.String(128), nullable=False),
        sa.Column("category", sa.String(48), nullable=False),
        sa.Column("version", sa.String(32), nullable=False),
        sa.Column("draft_manifest_json", _json(), nullable=False),
        sa.Column("published_manifest_json", _json(), nullable=True),
        sa.Column("published_manifest_hash", sa.String(64), nullable=True),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("install_count", sa.Integer(), nullable=False),
        sa.Column("publication_generation", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("slug", name="uq_community_plugins_slug"),
    )
    op.create_index("ix_community_plugins_publisher_id", "community_plugins", ["publisher_id"])
    op.create_index("ix_community_plugins_published_category", "community_plugins", ["category", "published_at"])
    op.create_table(
        "community_plugin_releases",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("plugin_id", sa.Uuid(), sa.ForeignKey("community_plugins.id", ondelete="CASCADE"), nullable=False),
        sa.Column("publisher_id", sa.Uuid(), nullable=False),
        sa.Column("version", sa.String(32), nullable=False),
        sa.Column("manifest_json", _json(), nullable=False),
        sa.Column("manifest_hash", sa.String(64), nullable=False),
        sa.Column("publication_generation", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("plugin_id", "version", name="uq_community_plugin_releases_version"),
    )
    op.create_index("ix_community_plugin_releases_plugin_id", "community_plugin_releases", ["plugin_id"])
    op.create_index("ix_community_plugin_releases_publisher_id", "community_plugin_releases", ["publisher_id"])
    op.create_index("ix_community_plugin_releases_manifest_hash", "community_plugin_releases", ["manifest_hash"])
    op.create_table(
        "plugin_installations",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("plugin_id", sa.Uuid(), sa.ForeignKey("community_plugins.id", ondelete="CASCADE"), nullable=False),
        sa.Column("release_id", sa.Uuid(), sa.ForeignKey("community_plugin_releases.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("installed_version", sa.String(32), nullable=False),
        sa.Column("installed_manifest_hash", sa.String(64), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("configuration_json", _json(), nullable=False),
        sa.Column("installed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("user_id", "plugin_id", name="uq_plugin_installations_user_plugin"),
    )
    op.create_index("ix_plugin_installations_user_id", "plugin_installations", ["user_id"])
    op.create_index("ix_plugin_installations_user_enabled", "plugin_installations", ["user_id", "enabled"])


_BASES = sa.table(
    "knowledge_bases",
    sa.column("id", sa.Uuid()),
    sa.column("user_id", sa.Uuid()),
    sa.column("active_revision_id", sa.Uuid()),
    sa.column("activation_generation", sa.Integer()),
    sa.column("access_generation", sa.Integer()),
)
_WORKFLOWS = sa.table(
    "workflows",
    sa.column("id", sa.Uuid()),
    sa.column("user_id", sa.Uuid()),
    sa.column("active_knowledge_revision_id", sa.Uuid()),
    sa.column("knowledge_activation_generation", sa.Integer()),
    sa.column("knowledge_access_generation", sa.Integer()),
)
_REVISIONS = sa.table(
    "knowledge_revisions",
    sa.column("id", sa.Uuid()),
    sa.column("user_id", sa.Uuid()),
    sa.column("knowledge_base_id", sa.Uuid()),
    sa.column("workflow_id", sa.Uuid()),
    sa.column("chunk_count", sa.Integer()),
)
_VERSIONS = sa.table(
    "knowledge_document_versions",
    sa.column("id", sa.Uuid()),
    sa.column("user_id", sa.Uuid()),
    sa.column("knowledge_base_id", sa.Uuid()),
    sa.column("workflow_id", sa.Uuid()),
    sa.column("source_document_id", sa.Uuid()),
    sa.column("representation_mime", sa.String(128)),
    sa.column("display_name", sa.String(512)),
    sa.column("source_url", sa.String(2048)),
    sa.column("tags_json", _json()),
    sa.column("chunk_count", sa.Integer()),
)
_MEMBERS = sa.table(
    "knowledge_revision_members",
    sa.column("revision_id", sa.Uuid()),
    sa.column("source_document_id", sa.Uuid()),
    sa.column("document_version_id", sa.Uuid()),
)
_DOCUMENTS = sa.table(
    "knowledge_documents",
    sa.column("id", sa.Uuid()),
    sa.column("workflow_id", sa.Uuid()),
    sa.column("knowledge_base_id", sa.Uuid()),
    sa.column("tags_json", _json()),
    sa.column("source_url", sa.String(2048)),
    sa.column("title", sa.String(255)),
    sa.column("text", sa.Text()),
    sa.column("embedding", _json()),
    sa.column("source_document_id", sa.Uuid()),
    sa.column("source_name", sa.String(512)),
    sa.column("source_mime", sa.String(128)),
    sa.column("chunk_index", sa.Integer()),
    sa.column("chunk_start", sa.Integer()),
    sa.column("chunk_end", sa.Integer()),
    sa.column("document_version_id", sa.Uuid()),
    sa.column("chunk_hash", sa.String(64)),
    sa.column("embedding_profile_hash", sa.String(64)),
    sa.column("created_at", sa.DateTime(timezone=True)),
    sa.column("updated_at", sa.DateTime(timezone=True)),
)
_POINTERS = sa.table(
    "knowledge_revision_pointers",
    sa.column("id", sa.Uuid()),
    sa.column("user_id", sa.Uuid()),
    sa.column("knowledge_base_id", sa.Uuid()),
    sa.column("workflow_id", sa.Uuid()),
    sa.column("active_revision_id", sa.Uuid()),
    sa.column("activation_generation", sa.Integer()),
    sa.column("access_generation", sa.Integer()),
)
_CHUNKS = sa.table(
    "knowledge_revision_chunks",
    sa.column("id", sa.Uuid()),
    sa.column("user_id", sa.Uuid()),
    sa.column("knowledge_base_id", sa.Uuid()),
    sa.column("workflow_id", sa.Uuid()),
    sa.column("document_version_id", sa.Uuid()),
    sa.column("chunk_index", sa.Integer()),
    sa.column("text", sa.Text()),
    sa.column("embedding", _json()),
    sa.column("chunk_start", sa.Integer()),
    sa.column("chunk_end", sa.Integer()),
    sa.column("content_hash", sa.String(64)),
    sa.column("embedding_profile_hash", sa.String(64)),
    sa.column("created_at", sa.DateTime(timezone=True)),
)


def _as_uuid(value) -> UUID | None:
    if value is None or isinstance(value, UUID):
        return value
    try:
        return UUID(str(value))
    except (ValueError, AttributeError) as exc:
        raise RuntimeError(f"Invalid UUID in knowledge migration data: {value!r}") from exc


def _scope(row, label: str) -> tuple[str, UUID]:
    base_id = _as_uuid(row["knowledge_base_id"])
    workflow_id = _as_uuid(row["workflow_id"])
    if (base_id is None) == (workflow_id is None):
        raise RuntimeError(f"{label} must reference exactly one knowledge owner scope")
    return ("knowledge_base", base_id) if base_id is not None else ("workflow", workflow_id)


def _owner_for_scope(bind, scope: tuple[str, UUID], user_id: UUID | None, label: str):
    if user_id is None:
        raise RuntimeError(f"{label} has no user identity")
    kind, owner_id = scope
    table = _BASES if kind == "knowledge_base" else _WORKFLOWS
    owner = bind.execute(sa.select(table).where(table.c.id == owner_id)).mappings().first()
    if owner is None:
        raise RuntimeError(f"{label} references an orphaned {kind} owner {owner_id}")
    if _as_uuid(owner["user_id"]) != user_id:
        raise RuntimeError(f"{label} crosses user/owner scope {owner_id}")
    return owner


def _migrate_legacy_pointers(bind) -> None:
    if not sa.inspect(bind).has_table("knowledge_revision_pointers"):
        return
    seen: set[tuple[str, UUID]] = set()
    for pointer in bind.execute(sa.select(_POINTERS)).mappings():
        label = f"legacy pointer {pointer['id']}"
        scope = _scope(pointer, label)
        if scope in seen:
            raise RuntimeError(f"Duplicate legacy pointer for scope {scope}")
        seen.add(scope)
        user_id = _as_uuid(pointer["user_id"])
        owner = _owner_for_scope(bind, scope, user_id, label)
        legacy_active = _as_uuid(pointer["active_revision_id"])
        if legacy_active is not None:
            revision = bind.execute(
                sa.select(_REVISIONS).where(_REVISIONS.c.id == legacy_active)
            ).mappings().first()
            if revision is None:
                raise RuntimeError(f"{label} references orphaned revision {legacy_active}")
            if _as_uuid(revision["user_id"]) != user_id:
                raise RuntimeError(f"{label} crosses revision user scope {legacy_active}")
            if _scope(revision, f"revision {legacy_active}") != scope:
                raise RuntimeError(f"{label} crosses revision owner scope {legacy_active}")

        legacy_activation = int(pointer["activation_generation"] or 0)
        legacy_access = int(pointer["access_generation"] or 0)
        if scope[0] == "knowledge_base":
            owner_active = _as_uuid(owner["active_revision_id"])
            owner_activation = int(owner["activation_generation"] or 0)
            owner_access = int(owner["access_generation"] or 0)
        else:
            owner_active = _as_uuid(owner["active_knowledge_revision_id"])
            owner_activation = int(owner["knowledge_activation_generation"] or 0)
            owner_access = int(owner["knowledge_access_generation"] or 0)

        selected = owner_active if owner_active is not None else legacy_active
        if (
            owner_active is not None
            and legacy_active is not None
            and owner_active != legacy_active
            and legacy_activation > owner_activation
        ):
            selected = legacy_active
        # Equal-generation conflicts retain the existing owner pointer.
        activation = max(owner_activation, legacy_activation)
        access = max(owner_access, legacy_access)
        if scope[0] == "knowledge_base":
            values = {
                "active_revision_id": selected,
                "activation_generation": activation,
                "access_generation": access,
            }
            current = (owner_active, owner_activation, owner_access)
            desired = (selected, activation, access)
            statement = _BASES.update().where(_BASES.c.id == scope[1]).values(**values)
        else:
            values = {
                "active_knowledge_revision_id": selected,
                "knowledge_activation_generation": activation,
                "knowledge_access_generation": access,
            }
            current = (owner_active, owner_activation, owner_access)
            desired = (selected, activation, access)
            statement = _WORKFLOWS.update().where(_WORKFLOWS.c.id == scope[1]).values(**values)
        if current != desired:
            bind.execute(statement)


def _backfill_legacy_knowledge() -> None:
    # These imports must remain local: remote 038 runs before the merged columns
    # exist and must never import the final ORM/service graph.
    from sqlalchemy.orm import Session
    from app.services.knowledge_revisions import backfill_all

    with Session(bind=op.get_bind()) as session:
        backfill_all(session)
        session.flush()


def _embedding(value):
    if value is None:
        return None
    result = list(value)
    return result or None


def _integer(value):
    return None if value is None else int(value)


def _immutable_chunk(row) -> tuple:
    """Content/citation identity; IDs and timestamps are handled separately."""
    return (
        _as_uuid(row["workflow_id"]),
        _as_uuid(row["knowledge_base_id"]),
        _as_uuid(row["document_version_id"]),
        _integer(row["chunk_index"]),
        row["text"],
        _embedding(row["embedding"]),
        _integer(row["chunk_start"]),
        _integer(row["chunk_end"]),
        row["chunk_hash"],
        row["embedding_profile_hash"],
        _as_uuid(row["source_document_id"]),
        row["source_name"],
        row["source_mime"],
        row["source_url"],
        row["title"],
        list(row["tags_json"] or []),
    )


def _reconcile_chunk_counts(bind, version_ids: set[UUID]) -> None:
    if not version_ids:
        return
    for version_id in version_ids:
        count = bind.execute(
            sa.select(sa.func.count(_DOCUMENTS.c.id)).where(
                _DOCUMENTS.c.document_version_id == version_id
            )
        ).scalar_one()
        bind.execute(
            _VERSIONS.update().where(_VERSIONS.c.id == version_id).values(chunk_count=count)
        )

    revision_ids: set[UUID] = set()
    for version_id in version_ids:
        version = bind.execute(
            sa.select(_VERSIONS).where(_VERSIONS.c.id == version_id)
        ).mappings().one()
        version_scope = _scope(version, f"document version {version_id}")
        for member in bind.execute(
            sa.select(_MEMBERS).where(_MEMBERS.c.document_version_id == version_id)
        ).mappings():
            revision_id = _as_uuid(member["revision_id"])
            revision = bind.execute(
                sa.select(_REVISIONS).where(_REVISIONS.c.id == revision_id)
            ).mappings().first()
            if revision is None:
                raise RuntimeError(f"Revision member references orphaned revision {revision_id}")
            if _as_uuid(revision["user_id"]) != _as_uuid(version["user_id"]):
                raise RuntimeError(f"Revision {revision_id} crosses version user scope")
            if _scope(revision, f"revision {revision_id}") != version_scope:
                raise RuntimeError(f"Revision {revision_id} crosses version owner scope")
            revision_ids.add(revision_id)

    for revision_id in revision_ids:
        revision = bind.execute(
            sa.select(_REVISIONS).where(_REVISIONS.c.id == revision_id)
        ).mappings().one()
        revision_scope = _scope(revision, f"revision {revision_id}")
        total = 0
        for member in bind.execute(
            sa.select(_MEMBERS).where(_MEMBERS.c.revision_id == revision_id)
        ).mappings():
            version_id = _as_uuid(member["document_version_id"])
            version = bind.execute(
                sa.select(_VERSIONS).where(_VERSIONS.c.id == version_id)
            ).mappings().first()
            if version is None:
                raise RuntimeError(f"Revision {revision_id} references orphaned version {version_id}")
            if _as_uuid(version["user_id"]) != _as_uuid(revision["user_id"]):
                raise RuntimeError(f"Revision {revision_id} crosses member user scope")
            if _scope(version, f"document version {version_id}") != revision_scope:
                raise RuntimeError(f"Revision {revision_id} crosses member owner scope")
            total += bind.execute(
                sa.select(sa.func.count(_DOCUMENTS.c.id)).where(
                    _DOCUMENTS.c.document_version_id == version_id
                )
            ).scalar_one()
        bind.execute(
            _REVISIONS.update().where(_REVISIONS.c.id == revision_id).values(chunk_count=total)
        )


def _migrate_legacy_chunks(bind) -> tuple[dict[UUID, list], set[UUID]]:
    vector_writes: dict[UUID, list] = {}
    vector_deletes: set[UUID] = set()
    if not sa.inspect(bind).has_table("knowledge_revision_chunks"):
        return vector_writes, vector_deletes

    affected_versions: set[UUID] = set()
    seen_keys: set[tuple[UUID, int]] = set()
    version_cache = {}
    for chunk in bind.execute(sa.select(_CHUNKS)).mappings():
        chunk_id = _as_uuid(chunk["id"])
        version_id = _as_uuid(chunk["document_version_id"])
        key = (version_id, int(chunk["chunk_index"]))
        if key in seen_keys:
            raise RuntimeError(f"Duplicate legacy chunk key {key}")
        seen_keys.add(key)
        label = f"legacy chunk {chunk_id}"
        if version_id not in version_cache:
            version = bind.execute(
                sa.select(_VERSIONS).where(_VERSIONS.c.id == version_id)
            ).mappings().first()
            if version is None:
                raise RuntimeError(f"{label} references orphaned document version {version_id}")
            version_cache[version_id] = version
        version = version_cache[version_id]
        user_id = _as_uuid(chunk["user_id"])
        if user_id != _as_uuid(version["user_id"]):
            raise RuntimeError(f"{label} crosses document-version user scope")
        chunk_scope = _scope(chunk, label)
        version_scope = _scope(version, f"document version {version_id}")
        if chunk_scope != version_scope:
            raise RuntimeError(f"{label} crosses document-version owner scope")
        _owner_for_scope(bind, version_scope, _as_uuid(version["user_id"]), f"document version {version_id}")

        expected = {
            "id": chunk_id,
            "workflow_id": chunk_scope[1] if chunk_scope[0] == "workflow" else None,
            "knowledge_base_id": chunk_scope[1] if chunk_scope[0] == "knowledge_base" else None,
            "tags_json": list(version["tags_json"] or []),
            "source_url": version["source_url"],
            "title": version["display_name"],
            "text": chunk["text"],
            "embedding": _embedding(chunk["embedding"]),
            "source_document_id": _as_uuid(version["source_document_id"]),
            "source_name": version["display_name"],
            "source_mime": version["representation_mime"],
            "chunk_index": int(chunk["chunk_index"]),
            "chunk_start": int(chunk["chunk_start"]),
            "chunk_end": int(chunk["chunk_end"]),
            "document_version_id": version_id,
            "chunk_hash": chunk["content_hash"],
            "embedding_profile_hash": chunk["embedding_profile_hash"],
            "created_at": chunk["created_at"],
            "updated_at": chunk["created_at"],
        }
        collision = bind.execute(
            sa.select(_DOCUMENTS).where(_DOCUMENTS.c.id == chunk_id)
        ).mappings().first()
        if collision is not None and (
            _as_uuid(collision["document_version_id"]),
            _integer(collision["chunk_index"]),
        ) != key:
            raise RuntimeError(f"{label} ID collides with a different canonical chunk")

        existing = bind.execute(
            sa.select(_DOCUMENTS).where(
                _DOCUMENTS.c.document_version_id == version_id,
                _DOCUMENTS.c.chunk_index == int(chunk["chunk_index"]),
            )
        ).mappings().all()
        expected_identity = _immutable_chunk(expected)
        for row in existing:
            if _immutable_chunk(row) != expected_identity:
                raise RuntimeError(f"Conflicting immutable canonical chunk for key {key}")

        if existing:
            survivor = next((row for row in existing if _as_uuid(row["id"]) == chunk_id), None)
            if survivor is None:
                survivor = min(existing, key=lambda row: str(_as_uuid(row["id"])))
            survivor_id = _as_uuid(survivor["id"])
            duplicate_ids = [
                _as_uuid(row["id"]) for row in existing if _as_uuid(row["id"]) != survivor_id
            ]
            if duplicate_ids:
                bind.execute(_DOCUMENTS.delete().where(_DOCUMENTS.c.id.in_(duplicate_ids)))
                vector_deletes.update(duplicate_ids)
            canonical_id = survivor_id
        else:
            bind.execute(_DOCUMENTS.insert().values(**expected))
            canonical_id = chunk_id
        if expected["embedding"]:
            vector_writes[canonical_id] = expected["embedding"]
        vector_deletes.discard(canonical_id)
        affected_versions.add(version_id)

    _reconcile_chunk_counts(bind, affected_versions)
    return vector_writes, vector_deletes


def _reindex_migrated_chunks(vector_writes: dict[UUID, list], vector_deletes: set[UUID]) -> None:
    if not vector_writes and not vector_deletes:
        return
    from sqlalchemy.orm import Session
    from app.services.vector_search import delete_embedding_vector, store_embedding_vector

    with Session(bind=op.get_bind()) as session:
        for document_id in vector_deletes:
            delete_embedding_vector(session, document_id)
        for document_id, embedding in vector_writes.items():
            store_embedding_vector(session, document_id, embedding)
        session.flush()


def _drop_legacy_tables(bind) -> None:
    inspector = sa.inspect(bind)
    for table_name in ("knowledge_revision_chunks", "knowledge_revision_pointers"):
        if inspector.has_table(table_name):
            op.drop_table(table_name)


def upgrade() -> None:
    bind = op.get_bind()
    _add_snapshot_item_foreign_key(bind)
    _add_core_columns()
    _add_shared_columns()
    _create_local_tables()

    # Preserve active legacy pointers before backfill_all considers sealing a
    # scope. Copying chunks afterwards ensures that pass only seals rows which
    # are still editable, rather than resealing newly migrated version rows.
    _migrate_legacy_pointers(bind)
    _backfill_legacy_knowledge()
    vector_writes, vector_deletes = _migrate_legacy_chunks(bind)
    _reindex_migrated_chunks(vector_writes, vector_deletes)
    _drop_legacy_tables(bind)


_LOCAL_TABLES = (
    "release_policies",
    "release_checks",
    "experiment_case_results",
    "workflow_releases",
    "run_repair_operations",
    "knowledge_source_exclusions",
    "knowledge_source_cursors",
    "knowledge_sync_states",
    "data_tables",
    "data_table_rows",
    "community_plugins",
    "community_plugin_releases",
    "plugin_installations",
)

_SHARED_COLUMN_NAMES = {
    "execution_manifests": ["schema_version", "dependency_hash", "runtime_fingerprint", "dependencies_json", "sealed_at"],
    "evaluation_snapshots": ["evaluator_config_json", "evaluator_hash", "content_erased_at", "sealed_at"],
    "evaluation_snapshot_items": ["dataset_item_id", "expected_output_source", "tags_json", "session_context_json", "memory_context_json", "provenance_json"],
    "run_repairs": ["source_summary_json", "active_context_id", "active_proposal_id", "selected_validation_id", "diagnosis_job_id", "pending_manifest_json", "cancel_requested_at", "expires_at"],
    "run_repair_contexts": ["context_hash", "evidence_index_json", "omissions_json", "source_permission_refs_json", "provider", "model", "content_expires_at", "revoked_at"],
    "run_repair_proposals": ["context_id", "source_proposal_id", "base_version_id", "base_graph_hash", "note", "diff_json", "evidence_refs_json", "dependency_diff_json", "validation_errors_json"],
    "run_repair_validations": ["experiment_id", "base_draft_revision", "decision_policy_json", "decision_policy_hash", "focal_case_id"],
    "knowledge_connections": ["scopes_json", "access_expires_at", "refresh_expires_at", "last_auth_error_code", "updated_at"],
    "knowledge_oauth_attempts": ["reconnect_connection_id", "initiator_key_hash", "nonce_hash", "encrypted_verifier", "encrypted_pending_tokens", "result_json"],
    "knowledge_sources": ["config_generation", "access_epoch", "access_status", "active_job_id", "next_sync_at", "next_access_check_at", "last_attempt_at", "last_content_checked_at", "last_content_changed_at", "last_reconciled_at", "last_error_at", "counts_json", "disconnected_at"],
    "knowledge_source_roots": ["drive_id", "config_generation", "removed_at"],
    "knowledge_source_documents": ["current_observed_version", "parent_ids_json", "root_ids_json", "drive_id", "last_access_checked_at", "access_valid_until", "current_access_epoch", "denied_through_epoch", "denied_at"],
    "knowledge_document_versions": ["source_id", "source_access_epoch", "document_access_epoch", "provider_version", "provider_modified_at", "metadata_hash", "processing_profile_hash", "representation_mime", "tags_json", "parser_version", "chunker_version", "chunk_settings_json"],
    "knowledge_revisions": ["parser_version", "chunker_version", "origin_job_id"],
    "knowledge_access_denials": ["source_id", "through_source_epoch", "through_document_epoch"],
}

_CORE_COLUMN_NAMES = {
    "workflows": ["published_release_id", "publication_generation"],
    "workflow_versions": ["provenance_json"],
    "workflow_runs": ["execution_manifest_id", "release_id"],
    "experiments": ["purpose", "options_json", "execution_safety_json", "evaluation_snapshot_id", "candidate_manifest_id", "baseline_manifest_id"],
}


def downgrade() -> None:
    # Legacy pointer/chunk tables and their dropped rows are intentionally not
    # recreated; nor is backfill_all's newly sealed revision history reversed.
    for table_name in reversed(_LOCAL_TABLES):
        op.drop_table(table_name)
    with op.batch_alter_table("evaluation_snapshot_items") as batch:
        batch.drop_constraint(
            "fk_evaluation_snapshot_items_snapshot_id",
            type_="foreignkey",
        )
    op.drop_index(
        "ix_knowledge_document_versions_source_id",
        table_name="knowledge_document_versions",
    )
    for table_name, columns in _SHARED_COLUMN_NAMES.items():
        with op.batch_alter_table(table_name) as batch:
            for column_name in reversed(columns):
                batch.drop_column(column_name)
    for table_name, columns in _CORE_COLUMN_NAMES.items():
        with op.batch_alter_table(table_name) as batch:
            for column_name in reversed(columns):
                batch.drop_column(column_name)
