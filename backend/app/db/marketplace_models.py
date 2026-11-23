"""Community plugin tables.

This module is deliberately separate from the application's central model module.
The parent integration imports these models before creating/migrating the schema.
Published package rows are immutable; installations pin one of those rows.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, Uuid, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.database import Base
from app.db.models import JSONType


class CommunityPlugin(Base):
    """A publisher-owned package with one current draft manifest."""

    __tablename__ = "community_plugins"
    __table_args__ = (
        UniqueConstraint("slug", name="uq_community_plugins_slug"),
        Index("ix_community_plugins_published_category", "category", "published_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    publisher_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    slug: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False)
    publisher: Mapped[str] = mapped_column(String(128), nullable=False)
    category: Mapped[str] = mapped_column(String(48), nullable=False, default="tools")
    version: Mapped[str] = mapped_column(String(32), nullable=False)
    draft_manifest_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    published_manifest_json: Mapped[dict | None] = mapped_column(JSONType, nullable=True)
    published_manifest_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="draft")
    install_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    publication_generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    releases: Mapped[list["CommunityPluginRelease"]] = relationship(
        back_populates="plugin", cascade="all, delete-orphan"
    )
    installations: Mapped[list["PluginInstallation"]] = relationship(
        back_populates="plugin", cascade="all, delete-orphan"
    )


class CommunityPluginRelease(Base):
    """An immutable, content-addressed publication of a declarative manifest."""

    __tablename__ = "community_plugin_releases"
    __table_args__ = (
        UniqueConstraint("plugin_id", "version", name="uq_community_plugin_releases_version"),
        Index("ix_community_plugin_releases_manifest_hash", "manifest_hash"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    plugin_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("community_plugins.id", ondelete="CASCADE"), nullable=False, index=True
    )
    publisher_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    version: Mapped[str] = mapped_column(String(32), nullable=False)
    manifest_json: Mapped[dict] = mapped_column(JSONType, nullable=False)
    manifest_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    publication_generation: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    plugin: Mapped[CommunityPlugin] = relationship(back_populates="releases")


class PluginInstallation(Base):
    """A user's pinned release, including its non-secret local configuration."""

    __tablename__ = "plugin_installations"
    __table_args__ = (
        UniqueConstraint("user_id", "plugin_id", name="uq_plugin_installations_user_plugin"),
        Index("ix_plugin_installations_user_enabled", "user_id", "enabled"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    plugin_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("community_plugins.id", ondelete="CASCADE"), nullable=False
    )
    release_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("community_plugin_releases.id", ondelete="RESTRICT"), nullable=False
    )
    installed_version: Mapped[str] = mapped_column(String(32), nullable=False)
    installed_manifest_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    enabled: Mapped[bool] = mapped_column(nullable=False, default=True)
    configuration_json: Mapped[dict] = mapped_column(JSONType, nullable=False, default=dict)
    installed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    plugin: Mapped[CommunityPlugin] = relationship(back_populates="installations")
    release: Mapped[CommunityPluginRelease] = relationship()
