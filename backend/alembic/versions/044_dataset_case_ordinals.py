"""Stable dataset insertion ordinals for reproducible evidence execution.

Revision ID: 044_dataset_case_ordinals
Revises: 043_roadmap_completion_addenda
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "044_dataset_case_ordinals"
down_revision: Union[str, Sequence[str], None] = "043_roadmap_completion_addenda"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("dataset_items") as batch_op:
        batch_op.add_column(sa.Column("ordinal", sa.Integer(), nullable=True))
        batch_op.create_index("ix_dataset_items_dataset_ordinal", ["dataset_id", "ordinal"])
    connection = op.get_bind()
    connection.execute(sa.text(
        "UPDATE dataset_items SET ordinal = "
        "(SELECT row_count FROM ("
        " SELECT other.id, row_number() OVER "
        " (PARTITION BY other.dataset_id ORDER BY other.created_at, other.id) - 1 AS row_count"
        " FROM dataset_items other"
        ") AS ordered WHERE ordered.id = dataset_items.id)"
    ))


def downgrade() -> None:
    with op.batch_alter_table("dataset_items") as batch_op:
        batch_op.drop_index("ix_dataset_items_dataset_ordinal")
        batch_op.drop_column("ordinal")
