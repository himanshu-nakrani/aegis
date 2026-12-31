"""Track invoke session origins and stamp the pre-cutover rows."""

import sqlalchemy as sa
from alembic import op

revision = "041_run_session_origin"
down_revision = "040_repair_mutation_receipts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("workflow_runs", sa.Column("session_origin", sa.String(16), nullable=True))
    runs = sa.table("workflow_runs", sa.column("session_id"), sa.column("session_origin"))
    op.execute(runs.update().where(runs.c.session_id.is_not(None)).values(session_origin="legacy"))


def downgrade() -> None:
    op.drop_column("workflow_runs", "session_origin")
