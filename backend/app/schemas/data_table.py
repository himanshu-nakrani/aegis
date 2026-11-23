"""API contracts for durable workflow tables."""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, Field, field_validator


def _clean_name(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("must not be blank")
    return cleaned


class DataTableCreate(BaseModel):
    workflow_id: UUID
    name: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=2000)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return _clean_name(value)


class DataTableUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=2000)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str | None:
        return _clean_name(value) if value is not None else value


class DataTableSummary(BaseModel):
    id: UUID
    workflow_id: UUID
    workflow_name: str
    name: str
    description: str | None = None
    row_count: int = 0
    created_at: datetime | None = None
    updated_at: datetime | None = None


class DataTableDetail(DataTableSummary):
    pass


class DataTableListResponse(BaseModel):
    items: list[DataTableSummary]
    total: int
    limit: int
    offset: int


class DataTableRowCreate(BaseModel):
    key: str = Field(min_length=1, max_length=256)
    data: dict[str, Any] = Field(default_factory=dict)

    @field_validator("key")
    @classmethod
    def validate_key(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("must not be blank")
        return value


class DataTableRowUpsert(DataTableRowCreate):
    pass


class DataTableRowUpdate(BaseModel):
    data: dict[str, Any]


class DataTableRowOut(BaseModel):
    id: UUID
    table_id: UUID
    key: str
    data: dict[str, Any]
    created_at: datetime | None = None
    updated_at: datetime | None = None


class DataTableRowLookupResponse(BaseModel):
    found: bool = False


class DataTableRowListResponse(BaseModel):
    items: list[DataTableRowOut]
    total: int
    limit: int
    offset: int


class DataTableRowLookup(BaseModel):
    key: str = Field(min_length=1, max_length=256)

    @field_validator("key")
    @classmethod
    def validate_key(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("must not be blank")
        return value


class DataTableDeleteResponse(BaseModel):
    deleted: bool
