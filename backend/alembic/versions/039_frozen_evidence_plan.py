"""Frozen evaluator plans and case provenance."""

import sqlalchemy as sa
from alembic import op

revision = "039_frozen_evidence_plan"
down_revision = "038_draft_revisions_repair"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("evaluation_snapshots", sa.Column("plan_json", sa.JSON(), nullable=True))
    op.add_column(
        "evaluation_snapshot_items", sa.Column("case_metadata_json", sa.JSON(), nullable=True)
    )
    op.create_table(
        "evaluation_fixture_sets",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), sa.ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False),
        sa.Column("content_hash", sa.String(64), nullable=False),
        sa.Column("records_json", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_evaluation_fixture_sets_user_id", "evaluation_fixture_sets", ["user_id"])
    op.create_index("ix_evaluation_fixture_sets_workflow_id", "evaluation_fixture_sets", ["workflow_id"])


def downgrade() -> None:
    connection = op.get_bind()
    if connection.execute(sa.text("SELECT 1 FROM evaluation_snapshots WHERE plan_json IS NOT NULL LIMIT 1")).first():
        raise RuntimeError("Cannot downgrade while frozen evidence depends on evaluator plans")
    if connection.execute(sa.text("SELECT 1 FROM evaluation_fixture_sets LIMIT 1")).first():
        raise RuntimeError("Cannot downgrade while evaluation fixtures exist")
    op.drop_table("evaluation_fixture_sets")
    op.drop_column("evaluation_snapshot_items", "case_metadata_json")
    op.drop_column("evaluation_snapshots", "plan_json")
