from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, field_validator, model_validator


Provider = Literal["google_drive", "notion", "s3"]


class OAuthStartRequest(BaseModel):
    knowledge_base_id: UUID
    reconnect_connection_id: UUID | None = None


class ConnectionCreateRequest(BaseModel):
    provider: Literal["notion", "s3"]
    display_name: str | None = Field(default=None, max_length=255)
    token: str | None = Field(default=None, max_length=8192)
    access_key_id: str | None = Field(default=None, max_length=255)
    secret_access_key: str | None = Field(default=None, max_length=4096)
    session_token: str | None = Field(default=None, max_length=8192)
    bucket: str | None = Field(default=None, max_length=63)
    region: str = Field(default="us-east-1", max_length=64)
    endpoint: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="after")
    def provider_secrets(self):
        if self.provider == "notion" and not self.token:
            raise ValueError("A Notion integration token is required")
        if self.provider == "s3" and not (
            self.access_key_id and self.secret_access_key and self.bucket
        ):
            raise ValueError("S3 requires a bucket, access key ID and secret access key")
        return self


class RootInput(BaseModel):
    remote_id: str = Field(min_length=1, max_length=2048)
    kind: Literal["auto", "file", "folder", "page", "block", "prefix"] = "folder"
    recursive: bool = True
    display_name: str | None = Field(default=None, max_length=512)
    drive_id: str | None = Field(default=None, max_length=255)


class SourceCreateRequest(BaseModel):
    connection_id: UUID
    roots: list[RootInput] = Field(min_length=1, max_length=20)
    excluded_file_ids: list[str] = Field(default_factory=list, max_length=5000)


class SourcePatchRequest(BaseModel):
    expected_config_generation: int = Field(ge=1)
    roots: list[RootInput] | None = Field(default=None, min_length=1, max_length=20)
    excluded_file_ids: list[str] | None = Field(default=None, max_length=5000)
    paused: bool | None = None


class SyncRequest(BaseModel):
    mode: Literal["full", "incremental"] = "incremental"
    expected_config_generation: int = Field(ge=1)


class ResolveRequest(BaseModel):
    file_id_or_url: str = Field(min_length=1, max_length=4096)


class RootResponse(BaseModel):
    id: UUID
    remote_file_id: str
    root_kind: str
    recursive: bool
    display_name: str | None
    drive_id: str | None
    config_generation: int
    removed_at: datetime | None


class ConnectionResponse(BaseModel):
    id: UUID
    provider: str
    status: str
    email_display: str | None
    display_name: str | None = None
    credential_generation: int
    access_expires_at: datetime | None = None
    attached_source_count: int = 0
    last_auth_error_code: str | None = None


class SourceResponse(BaseModel):
    id: UUID
    knowledge_base_id: UUID
    connection_id: UUID
    provider: str
    connection_label: str | None
    status: str
    paused: bool
    access_status: str
    config_generation: int
    access_epoch: int
    active_job_id: UUID | None
    next_sync_at: datetime | None
    next_access_check_at: datetime | None
    last_content_checked_at: datetime | None
    last_content_changed_at: datetime | None
    last_reconciled_at: datetime | None
    last_error_code: str | None
    disconnected_at: datetime | None
    freshness_status: str
    counts: dict
    roots: list[RootResponse]


class SyncJobResponse(BaseModel):
    job_id: UUID
    source_id: UUID
    status: str
    mode: str
    phase: str
    counts: dict
    revision_id: UUID | None
    error_code: str | None
    cancel_requested_at: datetime | None
    started_at: datetime
    completed_at: datetime | None


class RevisionResponse(BaseModel):
    id: UUID
    sequence: int
    content_hash: str
    member_count: int
    chunk_count: int
    created_at: datetime
    sealed_at: datetime
    active: bool
    access_status: str


class BrowseItem(BaseModel):
    id: str
    name: str
    mime_type: str | None = None
    kind: str
    drive_id: str | None = None
    selectable: bool
    reason: str | None = None


class BrowseResponse(BaseModel):
    items: list[BrowseItem]
    next_cursor: str | None = None


class ConnectorCapabilities(BaseModel):
    google_drive: dict
    notion: dict
    s3: dict


class OAuthStartResponse(BaseModel):
    attempt_id: UUID
    authorization_url: str
    expires_at: datetime


class RevisionQueryRequest(BaseModel):
    query: str = Field(min_length=1, max_length=4000)
    settings: dict | None = None
    tags: list[str] | None = None
    top_k: int | None = Field(default=None, ge=1, le=20)
    method: str | None = None


class DocumentImport(BaseModel):
    """Internal normalized provider document (never an OAuth-bearing API body)."""
    remote_id: str
    name: str
    mime: str
    content: bytes
    source_url: str | None = None
    provider_version: str | None = None
    modified_at: datetime | None = None
    parent_ids: list[str] = Field(default_factory=list)
    root_ids: list[str] = Field(default_factory=list)

    @field_validator("content")
    @classmethod
    def bounded_content(cls, value: bytes) -> bytes:
        if len(value) > 8 * 1024 * 1024:
            raise ValueError("remote_file_too_large")
        return value
