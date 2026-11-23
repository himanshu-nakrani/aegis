"""Durable, workflow-owned tabular data.

Kept separate from the central models module so the owning migration can import
this module explicitly when constructing schema metadata.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.types import Uuid

from app.db.database import Base
from app.db.models import JSONType


class DataTable(Base):
    __tablename__ = "data_tables"
    __table_args__ = (
        UniqueConstraint("workflow_id", "name", name="uq_data_tables_workflow_name"),
        Index("ix_data_tables_user_workflow", "user_id", "workflow_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    workflow_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("workflows.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    rows: Mapped[list["DataTableRow"]] = relationship(
        back_populates="table", cascade="all, delete-orphan"
    )


class DataTableRow(Base):
    __tablename__ = "data_table_rows"
    __table_args__ = (
        UniqueConstraint("table_id", "key", name="uq_data_table_rows_table_key"),
        Index("ix_data_table_rows_table_updated", "table_id", "updated_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    table_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("data_tables.id", ondelete="CASCADE"), nullable=False, index=True
    )
    key: Mapped[str] = mapped_column(String(256), nullable=False)
    data_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    table: Mapped[DataTable] = relationship(back_populates="rows")
