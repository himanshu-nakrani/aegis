"""Durable repair mutation receipts."""

import sqlalchemy as sa
from alembic import op

revision = "040_repair_mutation_receipts"
down_revision = "039_frozen_evidence_plan"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "run_repair_mutation_receipts",
        sa.Column("scope_hash", sa.String(64), primary_key=True),
        sa.Column("payload_hash", sa.String(64), nullable=False),
        sa.Column("result_json", sa.JSON(), nullable=True),
    )


def downgrade() -> None:
    op.drop_table("run_repair_mutation_receipts")
