from __future__ import annotations

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile

import asyncio
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.db.database import SessionLocal, get_db
from app.services.documents import MAX_UPLOAD_BYTES
from app.services.knowledge_library import (
    add_file,
    add_text,
    create_base,
    delete_base,
    delete_source,
    fetch_public_document,
    list_bases,
    list_sources,
    query_base,
    reindex_base,
    update_base,
)

router = APIRouter(prefix="/api/knowledge", tags=["knowledge"])


class KnowledgeBaseCreate(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str | None = None
    settings: dict | None = None


class KnowledgeBaseUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=128)
    description: str | None = None
    settings: dict | None = None


class KnowledgeTextCreate(BaseModel):
    title: str | None = Field(default=None, max_length=255)
    text: str = Field(min_length=1)
    tags: list[str] | None = None


class KnowledgeUrlCreate(BaseModel):
    url: str = Field(min_length=8, max_length=2048)
    title: str | None = Field(default=None, max_length=255)
    tags: list[str] | None = None


class KnowledgeQuery(BaseModel):
    query: str = Field(min_length=1, max_length=4000)
    settings: dict | None = None
    tags: list[str] | None = None
    top_k: int | None = Field(default=None, ge=1, le=20)
    method: str | None = None


def _tags_from_form(raw: str | None) -> list[str] | None:
    if not raw:
        return None
    return [part.strip() for part in raw.split(",") if part.strip()]


@router.get("")
def get_libraries(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return list_bases(db, user_id)


@router.get("/capabilities")
def get_capabilities():
    """Deployment support used by upload controls; no user media is sent here."""
    from app.config import settings

    enabled = bool(settings.google_api_key.strip() and settings.gemini_model.strip())
    return {
        "multimodal": enabled,
        "provider": "google",
        "model": settings.gemini_model,
        "max_bytes": MAX_UPLOAD_BYTES,
        "images": [".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif"],
        "audio": [".wav", ".mp3", ".aif", ".aiff", ".aac", ".ogg", ".flac"],
        "video": [".mp4", ".mpeg", ".mov", ".avi", ".flv", ".mpg", ".webm", ".wmv", ".3gp"],
        "message": (
            "Images, audio, and video are processed by Gemini into searchable descriptions/transcripts."
            if enabled
            else "Media ingestion requires GOOGLE_API_KEY and GEMINI_MODEL; text, PDF, and DOCX remain available."
        ),
    }


@router.post("", status_code=201)
def post_library(
    payload: KnowledgeBaseCreate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return create_base(
        db,
        user_id,
        name=payload.name,
        description=payload.description,
        settings=payload.settings,
    )


@router.patch("/{base_id}")
def patch_library(
    base_id: UUID,
    payload: KnowledgeBaseUpdate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return update_base(
        db,
        user_id,
        base_id,
        name=payload.name,
        description=payload.description,
        settings=payload.settings,
    )


@router.delete("/{base_id}", status_code=204)
def remove_library(
    base_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    delete_base(db, user_id, base_id)


@router.get("/{base_id}/documents")
def get_documents(
    base_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return list_sources(db, user_id, base_id)


@router.post("/{base_id}/documents", status_code=201)
def post_document(
    base_id: UUID,
    payload: KnowledgeTextCreate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return add_text(db, user_id, base_id, title=payload.title, text=payload.text, tags=payload.tags)




@router.post("/{base_id}/documents/upload", status_code=201)
async def post_upload(
    base_id: UUID,
    request: Request,
    user_id: UUID = Depends(get_current_user_id),
):
    from app.api.workflows import _capped_request_body, _parse_capped_multipart

    raw_limit = MAX_UPLOAD_BYTES + 64_000
    body = await _capped_request_body(request, raw_limit)
    form = await _parse_capped_multipart(request, body, MAX_UPLOAD_BYTES)
    upload = form.get("file")
    if upload is None:
        raise HTTPException(status_code=400, detail="file is required")
    content = await upload.read()
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="File exceeds the 8MB limit")
    title = form.get("title")
    tags = form.get("tags")
    title_text = title if isinstance(title, str) else None
    tag_text = tags if isinstance(tags, str) else None

    def _store():
        db = SessionLocal()
        try:
            return add_file(
                db,
                user_id,
                base_id,
                filename=getattr(upload, "filename", None) or "upload.txt",
                content=content,
                mime=getattr(upload, "content_type", None),
                title=title_text,
                tags=_tags_from_form(tag_text),
            )
        finally:
            db.close()

    try:
        return await asyncio.to_thread(_store)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/{base_id}/documents/url", status_code=201)
async def post_url(
    base_id: UUID,
    payload: KnowledgeUrlCreate,
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        content, mime, filename = await fetch_public_document(payload.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    def _store():
        db = SessionLocal()
        try:
            return add_file(
                db, user_id, base_id,
                filename=filename, content=content, mime=mime,
                title=payload.title, tags=payload.tags,
                source_url=payload.url[:2048],
            )
        finally:
            db.close()

    return await asyncio.to_thread(_store)


@router.delete("/{base_id}/documents/{source_id}", status_code=200)
def remove_document(
    base_id: UUID,
    source_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    deleted = delete_source(db, user_id, base_id, source_id)
    return {"deleted_chunks": deleted}


@router.post("/{base_id}/reindex")
def post_reindex(
    base_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    count = reindex_base(db, user_id, base_id)
    return {"reindexed": count}


@router.post("/{base_id}/query")
def post_query(
    base_id: UUID,
    payload: KnowledgeQuery,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return query_base(
        db,
        user_id,
        base_id,
        query=payload.query,
        settings_override=payload.settings,
        tags=payload.tags,
        top_k=payload.top_k,
        method=payload.method,
    )


@router.get("/libraries/{library_id}/revisions")
def knowledge_revisions(library_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    from app.services.knowledge_revisions import list_revisions
    return {"revisions": list_revisions(db, user_id, knowledge_base_id=library_id)}


@router.get("/revisions/{revision_id}")
def knowledge_revision_detail(revision_id: UUID, db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    from app.services.knowledge_revisions import revision_detail
    return revision_detail(db, user_id, revision_id)


@router.get("/revision/{revision_id}")
def knowledge_revision_query(revision_id: UUID, query: str = Query(min_length=1, max_length=4000), top_k: int = Query(default=6, ge=1, le=50), db: Session = Depends(get_db), user_id: UUID = Depends(get_current_user_id)):
    from app.services.knowledge_revisions import query_revision
    return query_revision(db, user_id, revision_id, query=query, top_k=top_k)
