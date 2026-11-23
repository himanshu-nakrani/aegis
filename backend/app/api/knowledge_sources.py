"""Knowledge connector and immutable revision routes.

Mount under ``/api/knowledge`` before the existing ``/{base_id}`` routes.
Provider secrets are write-only; response models contain no token fields.
"""
from __future__ import annotations

import secrets
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id, get_owner_user_id
from app.config import settings
from app.db import knowledge_models as km
from app.db.database import get_db
from app.schemas.knowledge_sources import (
    BrowseResponse,
    ConnectionCreateRequest,
    ConnectionResponse,
    ConnectorCapabilities,
    OAuthStartRequest,
    OAuthStartResponse,
    ResolveRequest,
    RevisionQueryRequest,
    RevisionResponse,
    SourceCreateRequest,
    SourcePatchRequest,
    SourceResponse,
    SyncJobResponse,
    SyncRequest,
)
from app.services import knowledge_sources as service
from app.services.knowledge_provider_clients import ProviderError, parse_drive_identifier
from app.services.knowledge_revisions import query_revision, revision_summary

router = APIRouter(prefix="/api/knowledge", tags=["knowledge-sources"])
FLOW_COOKIE = "aegis_knowledge_oauth"


def _api_key(request: Request) -> str:
    value = request.headers.get("x-aegis-api-key")
    if not value:
        authorization = request.headers.get("authorization", "")
        value = authorization.split(" ", 1)[1] if authorization.lower().startswith("bearer ") else ""
    return value


def _browser_binding(request: Request) -> str:
    # A Next same-origin proxy can overwrite this non-authenticating binding
    # with the flow-only cookie.  Direct local API use falls back to a random
    # browser secret in the HttpOnly cookie.
    supplied = request.cookies.get(FLOW_COOKIE)
    return supplied or secrets.token_urlsafe(32)


def _flow_cookie(response: Response, binding: str) -> None:
    configured_origins = str(getattr(settings, "cors_origins", ""))
    secure = "http://localhost" not in configured_origins and "http://127.0.0.1" not in configured_origins
    response.set_cookie(
        FLOW_COOKIE, binding, max_age=600, httponly=True, secure=secure,
        samesite="lax", path="/api/knowledge/connections/google-drive/oauth",
    )


def _error(exc: ProviderError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail={
        "code": exc.code, "message": exc.message, "retryable": exc.retryable,
        "job_id": None, "retry_at": None,
    })


@router.get("/connectors", response_model=ConnectorCapabilities)
def get_connectors(user_id: UUID = Depends(get_current_user_id)):
    return service.connector_capabilities()


@router.post("/connections", response_model=ConnectionResponse, status_code=201)
def create_connection(
    payload: ConnectionCreateRequest,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    try:
        return service.connection_out(db, service.create_secret_connection(db, user_id, payload))
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.get("/connections", response_model=list[ConnectionResponse])
def list_connections(user_id: UUID = Depends(get_current_user_id), db: Session = Depends(get_db)):
    return service.list_connections(db, user_id)


@router.post("/connections/google-drive/oauth/start", response_model=OAuthStartResponse, status_code=201)
def start_oauth(
    payload: OAuthStartRequest,
    request: Request,
    response: Response,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    binding = _browser_binding(request)
    try:
        attempt, url = service.start_google_oauth(
            db, user_id, base_id=payload.knowledge_base_id,
            reconnect_connection_id=payload.reconnect_connection_id,
            api_key=_api_key(request), browser_binding=binding,
        )
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc
    _flow_cookie(response, binding)
    return {"attempt_id": attempt.id, "authorization_url": url, "expires_at": attempt.expires_at}


@router.get("/connections/google-drive/oauth/callback", response_model=None)
def oauth_callback(
    request: Request,
    state: str = Query(min_length=1),
    code: str | None = None,
    error: str | None = None,
    db: Session = Depends(get_db),
):
    binding = request.cookies.get(FLOW_COOKIE, "")
    response = RedirectResponse("/", status_code=303)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    try:
        attempt = service.complete_google_callback(
            db, state=state, code=code, error=error, browser_binding=binding,
        )
    except ProviderError as exc:
        # No provider error/code is placed in the redirect target.
        response = RedirectResponse("/knowledge?connect_error=oauth_failed", status_code=303)
        response.headers["Cache-Control"] = "no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.delete_cookie(FLOW_COOKIE, path="/api/knowledge/connections/google-drive/oauth")
        return response
    target = f"/knowledge?library={attempt.knowledge_base_id}&connect_attempt={attempt.id}"
    response = RedirectResponse(target, status_code=303)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    # Completion is still required; retain the narrow flow-only binding.
    _flow_cookie(response, binding)
    return response


@router.post("/connections/google-drive/oauth/{attempt_id}/complete", response_model=ConnectionResponse)
def complete_oauth(
    attempt_id: UUID,
    request: Request,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    # Same-origin integration forwards this binding privately. Header auth is
    # still independently required by get_owner_user_id.
    binding = request.headers.get("x-aegis-knowledge-oauth-binding", "") or request.cookies.get(FLOW_COOKIE, "")
    try:
        return service.connection_out(db, service.complete_google_attempt(
            db, user_id, attempt_id, api_key=_api_key(request), browser_binding=binding,
        ))
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.get("/connections/{connection_id}/browse", response_model=BrowseResponse)
def browse_connection(
    connection_id: UUID,
    view: str = "my_drive",
    parent_id: str | None = None,
    drive_id: str | None = None,
    cursor: str | None = None,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    connection = service._owned_connection(db, user_id, connection_id)
    if connection.provider != "google_drive":
        raise HTTPException(status_code=400, detail="Only Google Drive supports account browsing")
    try:
        client = service.provider_client(db, connection)
        if view == "shared_drives":
            return {"items": [{"id": item, "name": item, "kind": "folder", "drive_id": item, "selectable": True} for item in sorted(client.member_drives())], "next_cursor": None}
        folder = parent_id or "root"
        page = client.list_children(folder, drive_id=drive_id, page_token=cursor)
        if page.get("incompleteSearch"):
            raise ProviderError("incomplete_drive_scan", "Drive browsing was incomplete", retryable=True)
        items = []
        for item in page.get("files", []):
            mime = item.get("mimeType")
            kind = "folder" if mime == "application/vnd.google-apps.folder" else "file"
            items.append({
                "id": item["id"], "name": item.get("name") or item["id"], "mime_type": mime,
                "kind": kind, "drive_id": item.get("driveId"),
                "selectable": kind == "folder" or client.supported(item),
                "reason": None if kind == "folder" or client.supported(item) else "unsupported_type",
            })
        return {"items": items, "next_cursor": page.get("nextPageToken")}
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.post("/connections/{connection_id}/resolve")
def resolve_connection_item(
    connection_id: UUID,
    payload: ResolveRequest,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    connection = service._owned_connection(db, user_id, connection_id)
    try:
        client = service.provider_client(db, connection)
        if connection.provider == "google_drive":
            item = client.metadata(parse_drive_identifier(payload.file_id_or_url))
        else:
            item = client.resolve_root(payload.file_id_or_url, kind="page")["metadata"]
        return {"id": item.get("id"), "name": item.get("name"), "mime_type": item.get("mimeType"), "drive_id": item.get("driveId")}
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.delete("/connections/{connection_id}", status_code=202)
def delete_connection(
    connection_id: UUID,
    if_match: int | None = Header(default=None, alias="If-Match"),
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    if if_match is None:
        raise HTTPException(status_code=400, detail="If-Match credential generation is required")
    try:
        return service.disconnect_connection(db, user_id, connection_id, if_match)
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.get("/{base_id}/sources", response_model=dict[str, list[SourceResponse]])
def get_sources(base_id: UUID, user_id: UUID = Depends(get_current_user_id), db: Session = Depends(get_db)):
    return {"items": service.list_sources(db, user_id, base_id)}


@router.post("/{base_id}/sources", status_code=202)
def create_source(
    base_id: UUID,
    payload: SourceCreateRequest,
    request: Request,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    key = request.headers.get("idempotency-key")
    if not key:
        raise HTTPException(status_code=400, detail="Idempotency-Key is required")
    try:
        source, job_id, coalesced = service.create_source(
            db, user_id, base_id, connection_id=payload.connection_id,
            roots=payload.roots, exclusions=payload.excluded_file_ids, idempotency_key=key,
        )
        return {"source": service.source_out(db, source), "job_id": job_id, "coalesced": coalesced}
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.patch("/{base_id}/sources/{source_id}", status_code=202)
def patch_source(
    base_id: UUID,
    source_id: UUID,
    payload: SourcePatchRequest,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    try:
        source, job_id = service.patch_source(
            db, user_id, base_id, source_id,
            expected_generation=payload.expected_config_generation,
            roots=payload.roots, exclusions=payload.excluded_file_ids, paused=payload.paused,
        )
        return {"source": service.source_out(db, source), "job_id": job_id}
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.post("/{base_id}/sources/{source_id}/sync", status_code=202)
def sync_source(
    base_id: UUID,
    source_id: UUID,
    payload: SyncRequest,
    request: Request,
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    key = request.headers.get("idempotency-key")
    if not key:
        raise HTTPException(status_code=400, detail="Idempotency-Key is required")
    try:
        job_id, coalesced = service.request_sync(
            db, user_id, base_id, source_id, mode=payload.mode,
            expected_config_generation=payload.expected_config_generation, idempotency_key=key,
        )
        return {"job_id": job_id, "coalesced": coalesced}
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.get("/{base_id}/sources/{source_id}/jobs", response_model=dict[str, list[SyncJobResponse]])
def source_jobs(base_id: UUID, source_id: UUID, user_id: UUID = Depends(get_current_user_id), db: Session = Depends(get_db)):
    return {"items": service.list_sync_jobs(db, user_id, base_id, source_id)}


@router.post("/{base_id}/sources/{source_id}/jobs/{job_id}/cancel", status_code=202)
def cancel_source_job(
    base_id: UUID, source_id: UUID, job_id: UUID,
    user_id: UUID = Depends(get_owner_user_id), db: Session = Depends(get_db),
):
    service._owned_source(db, user_id, base_id, source_id)
    state = db.query(km.KnowledgeSyncState).filter(km.KnowledgeSyncState.job_id == job_id, km.KnowledgeSyncState.source_id == source_id).first()
    if state is None:
        raise HTTPException(status_code=404, detail="Knowledge sync job was not found")
    return service.cancel_sync(db, user_id, job_id)


@router.delete("/{base_id}/sources/{source_id}", status_code=202)
def delete_source(
    base_id: UUID,
    source_id: UUID,
    if_match: int | None = Header(default=None, alias="If-Match"),
    user_id: UUID = Depends(get_owner_user_id),
    db: Session = Depends(get_db),
):
    if if_match is None:
        raise HTTPException(status_code=400, detail="If-Match configuration generation is required")
    try:
        return service.delete_source(db, user_id, base_id, source_id, if_match)
    except ProviderError as exc:
        db.rollback()
        raise _error(exc) from exc


@router.get("/{base_id}/revisions", response_model=dict[str, list[RevisionResponse]])
def revisions(base_id: UUID, user_id: UUID = Depends(get_current_user_id), db: Session = Depends(get_db)):
    service.get_owned(db, user_id, base_id)
    rows = db.query(km.KnowledgeRevision).filter(
        km.KnowledgeRevision.user_id == user_id, km.KnowledgeRevision.knowledge_base_id == base_id,
    ).order_by(km.KnowledgeRevision.sequence.desc()).limit(100).all()
    return {"items": [revision_summary(db, user_id, row) for row in rows]}


@router.post("/{base_id}/revisions/{revision_id}/query")
def query_knowledge_revision(
    base_id: UUID, revision_id: UUID, payload: RevisionQueryRequest,
    user_id: UUID = Depends(get_current_user_id), db: Session = Depends(get_db),
):
    service.get_owned(db, user_id, base_id)
    revision = db.query(km.KnowledgeRevision).filter(
        km.KnowledgeRevision.id == revision_id, km.KnowledgeRevision.user_id == user_id,
        km.KnowledgeRevision.knowledge_base_id == base_id,
    ).first()
    if revision is None:
        raise HTTPException(status_code=404, detail="Knowledge revision was not found")
    return query_revision(
        db, user_id, revision.id, query=payload.query, settings_override=payload.settings,
        tags=payload.tags, top_k=payload.top_k, method=payload.method,
    )
