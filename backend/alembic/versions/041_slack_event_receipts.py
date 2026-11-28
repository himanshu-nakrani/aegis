"""Scope Slack event replay receipts to a signing secret."""

import sqlalchemy as sa
from alembic import op

revision = "041_slack_event_receipts"
down_revision = "040_repair_mutation_receipts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "slack_event_receipts",
        sa.Column("signing_secret_fingerprint", sa.String(64), primary_key=True),
        sa.Column("event_id", sa.String(100), primary_key=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_slack_event_receipts_expires_at", "slack_event_receipts", ["expires_at"])


def downgrade() -> None:
    op.drop_index("ix_slack_event_receipts_expires_at", table_name="slack_event_receipts")
    op.drop_table("slack_event_receipts")
