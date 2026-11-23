"""Roadmap completion evidence, connector, repair, data-table, and plugin schema.

Revision ID: 038_roadmap_completion
Revises: 037_knowledge_libraries
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.schema import CreateIndex, CreateTable, DropIndex, DropTable

from app.db.database import Base
from app.db.models import JSONType
from app.services.workflow_versions import canonical_graph_hash

revision: str = "038_roadmap_completion"
down_revision: Union[str, Sequence[str], None] = "037_knowledge_libraries"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Dependency order: parent evidence before releases, connector parents before
# immutable revisions, plugin packages before published releases/installations.
_NEW_TABLES = (
    "execution_manifests",
    "evaluation_snapshots",
    "evaluation_snapshot_items",
    "release_policies",
    "release_checks",
    "workflow_releases",
    "experiment_case_results",
    "run_repairs",
    "run_repair_contexts",
    "run_repair_proposals",
    "run_repair_validations",
    "run_repair_operations",
    "knowledge_connections",
    "knowledge_oauth_attempts",
    "knowledge_sources",
    "knowledge_source_roots",
    "knowledge_source_exclusions",
    "knowledge_source_cursors",
    "knowledge_source_documents",
    "knowledge_document_versions",
    "knowledge_revision_chunks",
    "knowledge_revisions",
    "knowledge_revision_members",
    "knowledge_revision_pointers",
    "knowledge_access_denials",
    "knowledge_sync_states",
    "data_tables",
    "data_table_rows",
    "community_plugins",
    "community_plugin_releases",
    "plugin_installations",
)


def _core_additions():
    return {
        "workflows": [
            sa.Column("draft_version_id", sa.Uuid(), nullable=True),
            sa.Column("draft_revision", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("published_release_id", sa.Uuid(), nullable=True),
            sa.Column("publication_generation", sa.Integer(), nullable=False, server_default="0"),
        ],
        "workflow_versions": [
            sa.Column("graph_hash", sa.String(64), nullable=True),
            sa.Column("version_kind", sa.String(32), nullable=False, server_default="authoring"),
            sa.Column("provenance_json", JSONType(), nullable=True),
        ],
        "workflow_runs": [
            sa.Column("execution_manifest_id", sa.Uuid(), nullable=True),
            sa.Column("release_id", sa.Uuid(), nullable=True),
        ],
        "credentials": [
            sa.Column("execution_generation", sa.Integer(), nullable=False, server_default="1"),
        ],
        "datasets": [
            sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        ],
        "experiments": [
            sa.Column("purpose", sa.String(32), nullable=False, server_default="analysis"),
            sa.Column("options_json", JSONType(), nullable=True),
            sa.Column("execution_safety_json", JSONType(), nullable=True),
            sa.Column("evaluation_snapshot_id", sa.Uuid(), nullable=True),
            sa.Column("candidate_manifest_id", sa.Uuid(), nullable=True),
            sa.Column("baseline_manifest_id", sa.Uuid(), nullable=True),
        ],
        "background_jobs": [
            sa.Column("lease_token", sa.Uuid(), nullable=True),
            sa.Column("lease_expires_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("heartbeat_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("attempt_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("next_attempt_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("cancel_requested_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("idempotency_key", sa.String(255), nullable=True),
            sa.Column("payload_hash", sa.String(64), nullable=True),
        ],
    }


def _add_core_columns() -> None:
    for table_name, columns in _core_additions().items():
        with op.batch_alter_table(table_name) as batch:
            for column in columns:
                batch.add_column(column)


def _backfill_core_rows() -> None:
    bind = op.get_bind()
    versions = sa.table("workflow_versions", sa.column("id"), sa.column("graph_json"))
    workflows = sa.table("workflows", sa.column("id"), sa.column("draft_version_id"))

    for version_id, graph in bind.execute(sa.select(versions.c.id, versions.c.graph_json)):
        value = graph if isinstance(graph, dict) else {}
        bind.execute(
            versions.update().where(versions.c.id == version_id).values(
                graph_hash=canonical_graph_hash(value)
            )
        )

    latest = sa.table(
        "workflow_versions",
        sa.column("id"),
        sa.column("workflow_id"),
        sa.column("version_number"),
    )
    for workflow_id, draft_version_id in bind.execute(
        sa.select(workflows.c.id, workflows.c.draft_version_id)
    ):
        if draft_version_id is not None:
            continue
        selected = bind.execute(
            sa.select(latest.c.id)
            .where(latest.c.workflow_id == workflow_id)
            .order_by(latest.c.version_number.desc())
            .limit(1)
        ).scalar_one_or_none()
        bind.execute(
            workflows.update().where(workflows.c.id == workflow_id).values(
                draft_version_id=selected
            )
        )


def _create_new_tables() -> None:
    bind = op.get_bind()
    for table_name in _NEW_TABLES:
        table = Base.metadata.tables[table_name]
        bind.execute(CreateTable(table))
        for index in sorted(table.indexes, key=lambda item: item.name):
            bind.execute(CreateIndex(index))


def upgrade() -> None:
    _add_core_columns()
    _backfill_core_rows()
    _create_new_tables()


def downgrade() -> None:
    bind = op.get_bind()
    for table_name in reversed(_NEW_TABLES):
        table = Base.metadata.tables[table_name]
        for index in sorted(table.indexes, key=lambda item: item.name, reverse=True):
            bind.execute(DropIndex(index))
        bind.execute(DropTable(table))

    for table_name, columns in _core_additions().items():
        with op.batch_alter_table(table_name) as batch:
            for column in reversed(columns):
                batch.drop_column(column.name)
