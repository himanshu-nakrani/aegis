"""Owner-scoped connectors, durable sync reconciliation, and access lifecycle."""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.config import settings
from app.db import knowledge_models as km
from app.db import models
from app.db.database import SessionLocal
from app.schemas.knowledge_sources import ConnectionCreateRequest, RootInput
from app.services import crypto
from app.services.documents import MAX_UPLOAD_BYTES, parse_document
from app.services.knowledge_library import get_owned
from app.services.knowledge_provider_clients import (
    GOOGLE_SCOPES,
    GoogleDriveClient,
    GoogleOAuthClient,
    NotionClient,
    ProviderError,
    S3Client,
    S3Credentials,
    google_authorization_url,
    pkce_pair,
    validate_google_oidc,
)
from app.services.knowledge_revisions import (
    activate_candidates,
    deny_document,
    deny_source,
    stage_version,
    utcnow,
)


def _config(name: str, default: Any = None) -> Any:
    return getattr(settings, name, default)


def connector_capabilities() -> dict[str, dict[str, Any]]:
    configured = bool(_config("knowledge_connectors_enabled", False))
    encrypted = crypto.encryption_enabled()
    authenticated = bool(_config("auth_enabled", False))
    reason = None
    if not configured:
        reason = "Connectors are disabled by the administrator"
    elif not authenticated:
        reason = "Authenticated owner accounts are required"
    elif not encrypted:
        reason = "APP_ENCRYPTION_KEY is required; connector secrets cannot use plaintext fallback"
    google_oauth = bool(_config("knowledge_google_client_id", "") and _config("knowledge_google_client_secret", "") and _config("knowledge_google_redirect_uri", ""))
    testing = bool(_config("knowledge_google_oauth_testing_mode", False))
    common = {
        "available": configured and encrypted and authenticated,
        "unavailable_reason": reason,
        "limits": {"roots": 20, "discovered": 10000, "included_files": 2000, "max_depth": 30, "max_bytes": MAX_UPLOAD_BYTES},
    }
    return {
        "google_drive": {
            **common,
            "available": common["available"] and google_oauth,
            "unavailable_reason": reason or (None if google_oauth else "A dedicated Google Web OAuth client and exact redirect URI are required"),
            "supported_mimes": ["application/vnd.google-apps.document", "application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain", "text/markdown"],
            "oauth_testing_mode": testing,
        },
        "notion": {**common, "supported_mimes": ["notion_page_text"]},
        "s3": {**common, "supported_mimes": ["text/plain", "text/markdown", "application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]},
    }


def _require_setup() -> None:
    capabilities = connector_capabilities()
    if not capabilities["notion"]["available"]:
        raise ProviderError("connector_unavailable", capabilities["notion"]["unavailable_reason"], status=503)


def _secret_encrypt(payload: dict[str, Any]) -> str:
    if not crypto.encryption_enabled():
        raise ProviderError("encryption_unavailable", "Connector encryption is unavailable", status=503)
    raw = json.dumps(payload, separators=(",", ":"))
    encrypted = crypto.encrypt_value(raw)
    if not crypto.is_encrypted(encrypted):
        raise ProviderError("encryption_unavailable", "Connector secret was not encrypted", status=503)
    return encrypted


def _secret_decrypt(connection: km.KnowledgeConnection) -> dict[str, Any]:
    if not connection.encrypted_token_json or not crypto.is_encrypted(connection.encrypted_token_json):
        raise ProviderError("encryption_unavailable", "Connector grant is missing or unencrypted", status=503)
    try:
        value = json.loads(crypto.decrypt_value(connection.encrypted_token_json))
    except Exception as exc:
        raise ProviderError("encryption_unavailable", "Connector grant cannot be decrypted", status=503) from exc
    if not isinstance(value, dict):
        raise ProviderError("encryption_unavailable", "Connector grant is malformed", status=503)
    return value


def _owned_connection(db: Session, user_id: UUID, connection_id: UUID) -> km.KnowledgeConnection:
    row = db.query(km.KnowledgeConnection).filter(
        km.KnowledgeConnection.id == connection_id, km.KnowledgeConnection.user_id == user_id,
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Knowledge connection was not found")
    return row


def _owned_source(db: Session, user_id: UUID, base_id: UUID, source_id: UUID) -> km.KnowledgeSource:
    get_owned(db, user_id, base_id)
    row = db.query(km.KnowledgeSource).filter(
        km.KnowledgeSource.id == source_id,
        km.KnowledgeSource.user_id == user_id,
        km.KnowledgeSource.knowledge_base_id == base_id,
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Knowledge source was not found")
    return row


def _key_hash(api_key: str) -> str:
    return hashlib.sha256(api_key.encode("utf-8")).hexdigest()


def _flow_hash(value: str) -> str:
    return hashlib.sha256(value.encode("ascii")).hexdigest()


def start_google_oauth(
    db: Session, user_id: UUID, *, base_id: UUID, reconnect_connection_id: UUID | None,
    api_key: str, browser_binding: str,
) -> tuple[km.KnowledgeOAuthAttempt, str]:
    _require_setup()
    capabilities = connector_capabilities()["google_drive"]
    if not capabilities["available"]:
        raise ProviderError("connector_unavailable", capabilities["unavailable_reason"], status=503)
    get_owned(db, user_id, base_id)
    if reconnect_connection_id:
        _owned_connection(db, user_id, reconnect_connection_id)
    state = secrets.token_urlsafe(32)
    nonce = secrets.token_urlsafe(32)
    verifier, challenge = pkce_pair()
    attempt = km.KnowledgeOAuthAttempt(
        user_id=user_id,
        knowledge_base_id=base_id,
        reconnect_connection_id=reconnect_connection_id,
        initiator_key_hash=_key_hash(api_key),
        state_hash=_flow_hash(state),
        browser_binding_hash=_flow_hash(browser_binding),
        nonce_hash=_flow_hash(nonce),
        encrypted_verifier=_secret_encrypt({"verifier": verifier, "nonce": nonce}),
        expires_at=utcnow() + timedelta(minutes=10),
    )
    db.add(attempt)
    db.commit()
    url = google_authorization_url(
        client_id=_config("knowledge_google_client_id"),
        redirect_uri=_config("knowledge_google_redirect_uri"),
        state=state,
        nonce=nonce,
        challenge=challenge,
    )
    return attempt, url


def complete_google_callback(
    db: Session, *, state: str, code: str | None, error: str | None, browser_binding: str,
) -> km.KnowledgeOAuthAttempt:
    _require_setup()
    attempt = db.query(km.KnowledgeOAuthAttempt).filter(
        km.KnowledgeOAuthAttempt.state_hash == _flow_hash(state)
    ).first()
    if attempt is None:
        raise ProviderError("oauth_state_invalid", "OAuth state is invalid", status=400)
    if attempt.expires_at.replace(tzinfo=attempt.expires_at.tzinfo or timezone.utc) <= utcnow():
        attempt.status = "expired"
        attempt.encrypted_pending_tokens = None
        db.commit()
        raise ProviderError("oauth_attempt_expired", "OAuth attempt has expired; restart connection", status=410)
    if attempt.status != "pending":
        raise ProviderError("oauth_callback_replayed", "OAuth callback has already been consumed", status=409)
    if not hmac.compare_digest(attempt.browser_binding_hash, _flow_hash(browser_binding)):
        raise ProviderError("oauth_browser_binding_invalid", "OAuth browser binding does not match", status=400)
    # Mark exchanging before any network request so replay cannot double-exchange.
    changed = db.query(km.KnowledgeOAuthAttempt).filter(
        km.KnowledgeOAuthAttempt.id == attempt.id, km.KnowledgeOAuthAttempt.status == "pending"
    ).update({"status": "exchanging"}, synchronize_session=False)
    db.commit()
    if changed != 1:
        raise ProviderError("oauth_callback_replayed", "OAuth callback has already been consumed", status=409)
    if error or not code:
        attempt.status = "failed"
        db.commit()
        raise ProviderError("oauth_authorization_declined", "Google authorization was declined", status=400)
    try:
        temporary = json.loads(crypto.decrypt_value(attempt.encrypted_verifier))
        verifier = temporary["verifier"]
        nonce = temporary["nonce"]
        client = GoogleOAuthClient(
            _config("knowledge_google_client_id"),
            _config("knowledge_google_client_secret"),
            _config("knowledge_google_redirect_uri"),
        )
        tokens = client.exchange(code, verifier)
        granted = set(str(tokens.get("scope") or "").split())
        if not set(GOOGLE_SCOPES).issubset(granted):
            raise ProviderError("oauth_scope_incomplete", "Google did not grant the required read-only Drive and OpenID scopes", status=400)
        identity = validate_google_oidc(str(tokens.get("id_token") or ""), client_id=client.client_id, nonce=nonce)
        if not tokens.get("refresh_token") or not tokens.get("access_token"):
            raise ProviderError("oauth_tokens_incomplete", "Google did not issue offline connector tokens", status=400)
        attempt.encrypted_pending_tokens = _secret_encrypt({
            "tokens": tokens, "identity": identity, "client_id": client.client_id,
        })
        attempt.status = "awaiting_completion"
        db.commit()
        return attempt
    except Exception:
        attempt.status = "failed"
        attempt.encrypted_pending_tokens = None
        db.commit()
        raise


def complete_google_attempt(
    db: Session, user_id: UUID, attempt_id: UUID, *, api_key: str, browser_binding: str,
) -> km.KnowledgeConnection:
    _require_setup()
    attempt = db.query(km.KnowledgeOAuthAttempt).filter(
        km.KnowledgeOAuthAttempt.id == attempt_id, km.KnowledgeOAuthAttempt.user_id == user_id,
    ).first()
    if attempt is None:
        raise HTTPException(status_code=404, detail="OAuth attempt was not found")
    if not hmac.compare_digest(attempt.initiator_key_hash, _key_hash(api_key)):
        raise ProviderError("oauth_initiator_changed", "The initiating editor key no longer owns this attempt", status=403)
    if not hmac.compare_digest(attempt.browser_binding_hash, _flow_hash(browser_binding)):
        raise ProviderError("oauth_browser_binding_invalid", "OAuth browser binding does not match", status=400)
    if attempt.status == "completed" and attempt.result_json:
        return _owned_connection(db, user_id, UUID(attempt.result_json["connection_id"]))
    if attempt.status != "awaiting_completion":
        raise ProviderError("oauth_attempt_not_ready", "OAuth attempt is not ready for completion", status=409)
    if attempt.expires_at.replace(tzinfo=attempt.expires_at.tzinfo or timezone.utc) <= utcnow():
        raise ProviderError("oauth_attempt_expired", "OAuth attempt has expired; restart connection", status=410)
    pending = json.loads(crypto.decrypt_value(attempt.encrypted_pending_tokens or ""))
    tokens = pending["tokens"]
    identity = pending["identity"]
    client_id = pending["client_id"]
    connection = None
    if attempt.reconnect_connection_id:
        connection = _owned_connection(db, user_id, attempt.reconnect_connection_id)
        if connection.google_sub != identity["sub"]:
            raise ProviderError("oauth_account_mismatch", "Reconnect must use the same Google account", status=409)
    else:
        connection = db.query(km.KnowledgeConnection).filter(
            km.KnowledgeConnection.user_id == user_id,
            km.KnowledgeConnection.provider == "google_drive",
            km.KnowledgeConnection.oauth_client_identity == client_id,
            km.KnowledgeConnection.google_sub == identity["sub"],
        ).first()
    if connection is None:
        connection = km.KnowledgeConnection(
            user_id=user_id, provider="google_drive", oauth_client_identity=client_id,
            google_sub=identity["sub"],
        )
        db.add(connection)
    expires_in = int(tokens.get("expires_in") or 3600)
    connection.email_display = identity.get("email") or None
    connection.scopes_json = sorted(set(str(tokens.get("scope") or "").split()))
    connection.status = "connected"
    connection.encrypted_token_json = _secret_encrypt({"tokens": tokens})
    connection.access_expires_at = utcnow() + timedelta(seconds=expires_in)
    connection.refresh_expires_at = (
        utcnow() + timedelta(seconds=int(tokens["refresh_token_expires_in"]))
        if tokens.get("refresh_token_expires_in") else None
    )
    connection.last_auth_error_code = None
    connection.credential_generation += 1 if connection.id else 0
    connection.token_version += 1 if connection.id else 0
    attempt.status = "completed"
    attempt.consumed_at = utcnow()
    attempt.encrypted_pending_tokens = None
    attempt.result_json = {"connection_id": str(connection.id)} if connection.id else None
    db.flush()
    attempt.result_json = {"connection_id": str(connection.id)}
    from app.services.knowledge_revisions import reauthorize_source

    for source in db.query(km.KnowledgeSource).filter(km.KnowledgeSource.connection_id == connection.id).all():
        reauthorize_source(db, user_id, source.id)
        source.status = "paused" if source.paused else "pending"
        source.next_sync_at = utcnow()
    db.commit()
    return connection


def create_secret_connection(db: Session, user_id: UUID, payload: ConnectionCreateRequest) -> km.KnowledgeConnection:
    _require_setup()
    if payload.provider == "notion":
        tokens = {"token": payload.token}
        client = NotionClient(payload.token or "")
        identity = client.validate()
        row = km.KnowledgeConnection(
            user_id=user_id, provider="notion", oauth_client_identity="notion_integration",
            google_sub=identity["id"], email_display=payload.display_name or identity.get("name"),
            encrypted_token_json=_secret_encrypt(tokens), status="connected", scopes_json=["read_content"],
        )
    else:
        credentials = S3Credentials(
            payload.access_key_id or "", payload.secret_access_key or "", payload.session_token,
        )
        client = S3Client(credentials, payload.bucket or "", payload.region)
        identity = client.validate()
        row = km.KnowledgeConnection(
            user_id=user_id, provider="s3", oauth_client_identity=f"s3:{payload.region}:{payload.bucket}",
            google_sub=payload.access_key_id or "", email_display=payload.display_name or f"{payload.bucket} ({payload.region})",
            encrypted_token_json=_secret_encrypt({
                "access_key_id": payload.access_key_id, "secret_access_key": payload.secret_access_key,
                "session_token": payload.session_token, "bucket": payload.bucket, "region": payload.region,
            }),
            status="connected", scopes_json=["s3:ListBucket", "s3:GetObject"],
        )
    db.add(row)
    db.commit()
    return row


def access_token(db: Session, connection: km.KnowledgeConnection) -> str:
    if connection.status != "connected":
        raise ProviderError("provider_authentication_required", "Reconnect the provider account", status=409)
    secret = _secret_decrypt(connection)
    tokens = secret.get("tokens", {})
    expiry = connection.access_expires_at
    if expiry and expiry.replace(tzinfo=expiry.tzinfo or timezone.utc) <= utcnow() + timedelta(seconds=60):
        if connection.provider != "google_drive" or not tokens.get("refresh_token"):
            raise ProviderError("provider_authentication_required", "Reconnect the provider account", status=409)
        client = GoogleOAuthClient(
            _config("knowledge_google_client_id"), _config("knowledge_google_client_secret"),
            _config("knowledge_google_redirect_uri"),
        )
        expected_version = connection.token_version
        try:
            refreshed = client.refresh(tokens["refresh_token"])
        except ProviderError as exc:
            connection.status = "reauth_required"
            connection.last_auth_error_code = exc.code
            for source in db.query(km.KnowledgeSource).filter(km.KnowledgeSource.connection_id == connection.id).all():
                deny_source(db, connection.user_id, source.id, "provider_authentication_required")
            db.commit()
            raise
        tokens.update(refreshed)
        tokens.setdefault("refresh_token", secret.get("tokens", {}).get("refresh_token"))
        current = db.query(km.KnowledgeConnection).filter(km.KnowledgeConnection.id == connection.id).one()
        if current.token_version != expected_version:
            db.refresh(current)
            return access_token(db, current)
        current.encrypted_token_json = _secret_encrypt({"tokens": tokens})
        current.access_expires_at = utcnow() + timedelta(seconds=int(refreshed.get("expires_in") or 3600))
        current.token_version += 1
        db.commit()
        return str(tokens["access_token"])
    token = tokens.get("access_token") or tokens.get("token")
    if not token:
        raise ProviderError("provider_authentication_required", "Reconnect the provider account", status=409)
    return str(token)


def provider_client(db: Session, connection: km.KnowledgeConnection):
    secret = _secret_decrypt(connection)
    if connection.provider == "google_drive":
        return GoogleDriveClient(access_token(db, connection))
    if connection.provider == "notion":
        return NotionClient(secret["token"])
    if connection.provider == "s3":
        return S3Client(S3Credentials(
            secret["access_key_id"], secret["secret_access_key"], secret.get("session_token"),
        ), secret["bucket"], secret["region"])
    raise ProviderError("unsupported_provider", "Provider is not supported", status=400)


def connection_out(db: Session, row: km.KnowledgeConnection) -> dict[str, Any]:
    count = db.query(func.count(km.KnowledgeSource.id)).filter(
        km.KnowledgeSource.connection_id == row.id,
        km.KnowledgeSource.status != "disconnected",
    ).scalar() or 0
    return {
        "id": row.id, "provider": row.provider, "status": row.status,
        "email_display": row.email_display, "display_name": row.email_display,
        "credential_generation": row.credential_generation,
        "access_expires_at": row.access_expires_at, "attached_source_count": count,
        "last_auth_error_code": row.last_auth_error_code,
    }


def _root_out(row: km.KnowledgeSourceRoot) -> dict[str, Any]:
    return {
        "id": row.id, "remote_file_id": row.remote_file_id, "root_kind": row.root_kind,
        "recursive": row.recursive, "display_name": row.display_name, "drive_id": row.drive_id,
        "config_generation": row.config_generation, "removed_at": row.removed_at,
    }


def source_out(db: Session, row: km.KnowledgeSource) -> dict[str, Any]:
    connection = _owned_connection(db, row.user_id, row.connection_id)
    last = row.last_content_checked_at
    if last and last.tzinfo is None:
        last = last.replace(tzinfo=timezone.utc)
    fresh = bool(last and not row.paused and row.access_status == "allowed" and last >= utcnow() - timedelta(minutes=10) and row.status == "ready")
    roots = db.query(km.KnowledgeSourceRoot).filter(
        km.KnowledgeSourceRoot.source_id == row.id, km.KnowledgeSourceRoot.removed_at.is_(None),
    ).order_by(km.KnowledgeSourceRoot.created_at if hasattr(km.KnowledgeSourceRoot, "created_at") else km.KnowledgeSourceRoot.id).all()
    return {
        "id": row.id, "knowledge_base_id": row.knowledge_base_id, "connection_id": row.connection_id,
        "provider": connection.provider, "connection_label": connection.email_display,
        "status": row.status, "paused": row.paused, "access_status": row.access_status,
        "config_generation": row.config_generation, "access_epoch": row.access_epoch,
        "active_job_id": row.active_job_id, "next_sync_at": row.next_sync_at,
        "next_access_check_at": row.next_access_check_at,
        "last_content_checked_at": row.last_content_checked_at,
        "last_content_changed_at": row.last_content_changed_at,
        "last_reconciled_at": row.last_reconciled_at,
        "last_error_code": row.last_error_code, "disconnected_at": row.disconnected_at,
        "freshness_status": "fresh" if fresh else ("stale" if last else "unknown"),
        "counts": dict(row.counts_json or {}), "roots": [_root_out(root) for root in roots],
    }


def _canonical_roots(roots: list[RootInput]) -> str:
    return json.dumps([root.model_dump(mode="json") for root in roots], sort_keys=True, separators=(",", ":"))


def _validate_roots(client, provider: str, roots: list[RootInput]) -> list[dict[str, Any]]:
    if not roots or len(roots) > 20:
        raise ProviderError("invalid_root_count", "Between 1 and 20 roots are required", status=422)
    validated: list[dict[str, Any]] = []
    seen: set[str] = set()
    for root in roots:
        if root.remote_id in seen:
            continue
        seen.add(root.remote_id)
        if provider == "google_drive":
            kind = root.kind if root.kind in {"auto", "file", "folder"} else "folder"
            resolved = client.resolve_root(root.remote_id, kind=kind, drive_id=root.drive_id)
            resolved["recursive"] = True
        elif provider == "notion":
            resolved = client.resolve_root(root.remote_id, kind=root.kind)
            resolved["recursive"] = root.recursive
        else:
            prefix = root.remote_id.strip()
            if len(prefix) > 1024 or prefix.startswith("https://"):
                raise ProviderError("invalid_s3_prefix", "S3 roots are bucket-relative key prefixes", status=422)
            resolved = {"id": prefix, "name": root.display_name or prefix or "Bucket root", "kind": "prefix", "recursive": True, "metadata": {}}
        if root.display_name:
            resolved["name"] = root.display_name
        validated.append(resolved)
    return validated


def _enqueue_sync(
    db: Session, source: km.KnowledgeSource, connection: km.KnowledgeConnection,
    *, mode: str, idempotency_key: str | None, request_hash: str,
) -> tuple[km.KnowledgeSyncState, bool]:
    if source.active_job_id:
        existing = db.query(km.KnowledgeSyncState).filter(km.KnowledgeSyncState.job_id == source.active_job_id).first()
        if existing and existing.completed_at is None:
            return existing, True
    if idempotency_key:
        existing = db.query(km.KnowledgeSyncState).filter(
            km.KnowledgeSyncState.source_id == source.id,
            km.KnowledgeSyncState.idempotency_key == idempotency_key,
        ).first()
        if existing:
            if existing.request_hash != request_hash:
                raise ProviderError("idempotency_conflict", "Idempotency key was used with a different request", status=409)
            return existing, True
    job = models.BackgroundJob(
        job_type="knowledge_source_sync", status="queued", user_id=source.user_id,
        payload_json={"source_id": str(source.id)}, result_json=None,
    )
    db.add(job)
    db.flush()
    state = km.KnowledgeSyncState(
        job_id=job.id, user_id=source.user_id, source_id=source.id, mode=mode,
        expected_config_generation=source.config_generation,
        expected_credential_generation=connection.credential_generation,
        expected_source_epoch=source.access_epoch,
        idempotency_key=idempotency_key, request_hash=request_hash,
    )
    db.add(state)
    source.active_job_id = job.id
    source.last_attempt_at = utcnow()
    db.flush()
    return state, False


def _schedule(source: km.KnowledgeSource) -> None:
    seconds = int(_config("knowledge_sync_interval_seconds", 300))
    jitter = int(int(source.id.hex, 16) % max(1, int(_config("knowledge_sync_jitter_seconds", 30)) + 1))
    source.next_sync_at = utcnow() + timedelta(seconds=seconds + jitter)
    source.next_access_check_at = utcnow() + timedelta(seconds=int(_config("knowledge_access_check_seconds", 300)))


def create_source(
    db: Session, user_id: UUID, base_id: UUID, *, connection_id: UUID,
    roots: list[RootInput], exclusions: list[str], idempotency_key: str | None,
) -> tuple[km.KnowledgeSource, UUID, bool]:
    _require_setup()
    get_owned(db, user_id, base_id)
    connection = _owned_connection(db, user_id, connection_id)
    if connection.status != "connected":
        raise ProviderError("provider_authentication_required", "Reconnect the provider account first", status=409)
    client = provider_client(db, connection)
    resolved = _validate_roots(client, connection.provider, roots)
    previous = db.query(km.KnowledgeSource).filter(
        km.KnowledgeSource.knowledge_base_id == base_id, km.KnowledgeSource.connection_id == connection.id,
    ).first()
    if previous and previous.status != "disconnected":
        raise ProviderError("source_already_exists", "This connection already has a source in the library", status=409)
    source = km.KnowledgeSource(
        user_id=user_id, knowledge_base_id=base_id, connection_id=connection.id,
        status="pending", next_sync_at=utcnow(), next_access_check_at=utcnow(),
    )
    db.add(source)
    db.flush()
    for item in resolved:
        db.add(km.KnowledgeSourceRoot(
            user_id=user_id, source_id=source.id, remote_file_id=str(item["id"]),
            root_kind=item.get("kind") or item.get("root_kind") or (
                "folder" if item.get("metadata", {}).get("mimeType") == "application/vnd.google-apps.folder" else "prefix" if connection.provider == "s3" else "page" if connection.provider == "notion" else "file"
            ),
            drive_id=item.get("drive_id"), recursive=bool(item.get("recursive", True)),
            display_name=item.get("name"), config_generation=source.config_generation,
        ))
    for remote_id in set(exclusions):
        db.add(km.KnowledgeSourceExclusion(source_id=source.id, remote_file_id=remote_id, user_id=user_id))
    request_hash = hashlib.sha256((_canonical_roots(roots) + json.dumps(sorted(exclusions))).encode()).hexdigest()
    state, coalesced = _enqueue_sync(db, source, connection, mode="full", idempotency_key=idempotency_key, request_hash=request_hash)
    db.commit()
    return source, state.job_id, coalesced


def request_sync(
    db: Session, user_id: UUID, base_id: UUID, source_id: UUID, *, mode: str,
    expected_config_generation: int, idempotency_key: str | None,
) -> tuple[UUID, bool]:
    source = _owned_source(db, user_id, base_id, source_id)
    if source.config_generation != expected_config_generation:
        raise ProviderError("source_generation_conflict", "Source configuration has changed", status=409)
    if source.status == "disconnected" or source.access_status != "allowed":
        raise ProviderError("source_disconnected", "The source is not connected", status=409)
    connection = _owned_connection(db, user_id, source.connection_id)
    request_hash = hashlib.sha256(f"{mode}:{expected_config_generation}".encode()).hexdigest()
    state, coalesced = _enqueue_sync(db, source, connection, mode=mode, idempotency_key=idempotency_key, request_hash=request_hash)
    db.commit()
    return state.job_id, coalesced


def patch_source(
    db: Session, user_id: UUID, base_id: UUID, source_id: UUID, *,
    expected_generation: int, roots: list[RootInput] | None,
    exclusions: list[str] | None, paused: bool | None,
) -> tuple[km.KnowledgeSource, UUID | None]:
    source = _owned_source(db, user_id, base_id, source_id)
    if source.config_generation != expected_generation:
        raise ProviderError("source_generation_conflict", "Source configuration has changed", status=409)
    connection = _owned_connection(db, user_id, source.connection_id)
    needs_sync = False
    if paused is not None:
        source.paused = paused
        source.status = "paused" if paused else ("ready" if source.last_reconciled_at else "pending")
        if not paused:
            source.next_sync_at = utcnow()
            needs_sync = True
    if roots is not None or exclusions is not None:
        source.config_generation += 1
        needs_sync = not source.paused
        if roots is not None:
            validated = _validate_roots(provider_client(db, connection), connection.provider, roots)
            current = db.query(km.KnowledgeSourceRoot).filter(
                km.KnowledgeSourceRoot.source_id == source.id, km.KnowledgeSourceRoot.removed_at.is_(None),
            ).all()
            allowed_ids = {str(item["id"]) for item in validated}
            for old in current:
                if old.remote_file_id not in allowed_ids:
                    old.removed_at = utcnow()
            existing = {root.remote_file_id: root for root in current}
            for item in validated:
                old = existing.get(str(item["id"]))
                if old:
                    old.removed_at = None
                    old.config_generation = source.config_generation
                    old.display_name = item.get("name")
                    old.drive_id = item.get("drive_id")
                    old.recursive = item.get("recursive", True)
                else:
                    db.add(km.KnowledgeSourceRoot(
                        user_id=user_id, source_id=source.id, remote_file_id=str(item["id"]),
                        root_kind=item.get("kind", "folder"), drive_id=item.get("drive_id"),
                        recursive=item.get("recursive", True), display_name=item.get("name"),
                        config_generation=source.config_generation,
                    ))
            # Membership denial takes effect before the next remote scan.
            for document in db.query(km.KnowledgeSourceDocument).filter(
                km.KnowledgeSourceDocument.source_id == source.id
            ).all():
                if not set(document.root_ids_json or []).intersection(allowed_ids):
                    deny_document(db, user_id, document.id, "selection_removed")
        if exclusions is not None:
            db.query(km.KnowledgeSourceExclusion).filter(km.KnowledgeSourceExclusion.source_id == source.id).delete()
            for remote_id in set(exclusions):
                db.add(km.KnowledgeSourceExclusion(source_id=source.id, remote_file_id=remote_id, user_id=user_id))
            for document in db.query(km.KnowledgeSourceDocument).filter(
                km.KnowledgeSourceDocument.source_id == source.id
            ).all():
                if document.remote_file_id in set(exclusions):
                    deny_document(db, user_id, document.id, "owner_excluded")
        if source.active_job_id:
            cancel_sync(db, user_id, source.active_job_id, commit=False)
            source.active_job_id = None
    job_id = None
    if needs_sync and source.access_status == "allowed" and source.status != "disconnected":
        request_hash = hashlib.sha256(f"patch:{source.config_generation}".encode()).hexdigest()
        state, _ = _enqueue_sync(db, source, connection, mode="full", idempotency_key=None, request_hash=request_hash)
        job_id = state.job_id
    db.commit()
    return source, job_id


def list_connections(db: Session, user_id: UUID) -> list[dict[str, Any]]:
    rows = db.query(km.KnowledgeConnection).filter(km.KnowledgeConnection.user_id == user_id).order_by(km.KnowledgeConnection.created_at).all()
    return [connection_out(db, row) for row in rows]


def list_sources(db: Session, user_id: UUID, base_id: UUID) -> list[dict[str, Any]]:
    get_owned(db, user_id, base_id)
    rows = db.query(km.KnowledgeSource).filter(
        km.KnowledgeSource.user_id == user_id, km.KnowledgeSource.knowledge_base_id == base_id,
    ).order_by(km.KnowledgeSource.created_at).all()
    return [source_out(db, row) for row in rows]


def list_sync_jobs(db: Session, user_id: UUID, base_id: UUID, source_id: UUID) -> list[dict[str, Any]]:
    _owned_source(db, user_id, base_id, source_id)
    rows = db.query(km.KnowledgeSyncState).filter(
        km.KnowledgeSyncState.user_id == user_id, km.KnowledgeSyncState.source_id == source_id,
    ).order_by(km.KnowledgeSyncState.started_at.desc()).limit(100).all()
    jobs = {row.id: row for row in db.query(models.BackgroundJob).filter(models.BackgroundJob.id.in_([s.job_id for s in rows])).all()} if rows else {}
    return [{
        "job_id": state.job_id, "source_id": state.source_id,
        "status": jobs[state.job_id].status if state.job_id in jobs else "unknown",
        "mode": state.mode, "phase": state.phase, "counts": state.counts_json or {},
        "revision_id": state.revision_id, "error_code": state.error_code,
        "cancel_requested_at": state.cancel_requested_at, "started_at": state.started_at,
        "completed_at": state.completed_at,
    } for state in rows]


def cancel_sync(db: Session, user_id: UUID, job_id: UUID, *, commit: bool = True) -> dict[str, Any]:
    state = db.query(km.KnowledgeSyncState).filter(
        km.KnowledgeSyncState.job_id == job_id, km.KnowledgeSyncState.user_id == user_id,
    ).first()
    if state is None:
        raise HTTPException(status_code=404, detail="Knowledge sync job was not found")
    if state.completed_at:
        return {"job_id": str(job_id), "status": "completed", "already_activated": bool(state.revision_id)}
    state.cancel_requested_at = utcnow()
    job = db.query(models.BackgroundJob).filter(models.BackgroundJob.id == job_id).first()
    if job and job.status == "queued":
        job.status = "cancelled"
        job.completed_at = utcnow()
        state.phase = "cancelled"
        state.completed_at = utcnow()
    if commit:
        db.commit()
    return {"job_id": str(job_id), "status": job.status if job else "unknown", "cancel_requested_at": state.cancel_requested_at}


def delete_source(db: Session, user_id: UUID, base_id: UUID, source_id: UUID, expected_generation: int) -> dict[str, Any]:
    source = _owned_source(db, user_id, base_id, source_id)
    if source.config_generation != expected_generation:
        raise ProviderError("source_generation_conflict", "Source configuration has changed", status=409)
    if source.status == "disconnected":
        return {"status": "disconnected", "affected_document_count": 0}
    count = deny_source(db, user_id, source_id, "source_disconnected")
    source.status = "disconnected"
    source.disconnected_at = utcnow()
    if source.active_job_id:
        cancel_sync(db, user_id, source.active_job_id, commit=False)
    db.commit()
    return {"status": "disconnected", "affected_document_count": count}


def disconnect_connection(db: Session, user_id: UUID, connection_id: UUID, expected_generation: int) -> dict[str, Any]:
    connection = _owned_connection(db, user_id, connection_id)
    if connection.credential_generation != expected_generation:
        raise ProviderError("connection_generation_conflict", "Connection authorization has changed", status=409)
    if connection.status == "disconnected":
        return {"status": "disconnected", "affected_source_count": 0, "remote_revocation_status": "not_applicable"}
    secret = _secret_decrypt(connection)
    sources = db.query(km.KnowledgeSource).filter(
        km.KnowledgeSource.connection_id == connection.id, km.KnowledgeSource.status != "disconnected",
    ).all()
    for source in sources:
        deny_source(db, user_id, source.id, "connection_disconnected")
        source.status = "disconnected"
        source.disconnected_at = utcnow()
        if source.active_job_id:
            cancel_sync(db, user_id, source.active_job_id, commit=False)
    connection.credential_generation += 1
    connection.token_version += 1
    connection.status = "disconnected"
    connection.disconnected_at = utcnow()
    connection.encrypted_token_json = None
    remote_status = "not_applicable"
    if connection.provider == "google_drive":
        token = secret.get("tokens", {}).get("refresh_token") or secret.get("tokens", {}).get("access_token")
        if token:
            try:
                GoogleOAuthClient(
                    _config("knowledge_google_client_id"), _config("knowledge_google_client_secret"),
                    _config("knowledge_google_redirect_uri"),
                ).revoke(token)
                remote_status = "confirmed"
            except Exception:
                # Local denial above is authoritative.  Do not pretend a failed
                # remote revoke succeeded; token material is no longer executable.
                remote_status = "failed_remove_in_google_account"
    db.commit()
    return {"status": "disconnected", "affected_source_count": len(sources), "remote_revocation_status": remote_status}


def _resolved_roots_for_sync(db: Session, source: km.KnowledgeSource, client, provider: str) -> list[dict[str, Any]]:
    roots = db.query(km.KnowledgeSourceRoot).filter(
        km.KnowledgeSourceRoot.source_id == source.id, km.KnowledgeSourceRoot.removed_at.is_(None),
    ).all()
    if not roots:
        raise ProviderError("no_active_roots", "No selected roots remain", status=422)
    root_inputs = [RootInput(
        remote_id=row.remote_file_id, kind=row.root_kind, recursive=row.recursive,
        display_name=row.display_name, drive_id=row.drive_id,
    ) for row in roots]
    return _validate_roots(client, provider, root_inputs)


def _parser_filename(document) -> str:
    mime = document.mime
    if mime == "application/pdf":
        return "remote.pdf"
    if mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        return "remote.docx"
    if document.name.lower().endswith((".md", ".markdown")) or mime in {"text/markdown", "text/x-markdown"}:
        return "remote.md"
    return "remote.txt"


def dispatch_source_sync(job_id: UUID, *, lease_token: UUID | None = None) -> dict[str, Any]:
    """Durable connector reconciliation with optional queue lease fencing.

    Ownership and source selection come from ``knowledge_sync_states``, not an
    untrusted payload user ID.  All staging is rolled back on failure.  Access
    denials are committed in their own transaction before an error is returned.
    """
    db = SessionLocal()
    try:
        state = db.query(km.KnowledgeSyncState).filter(km.KnowledgeSyncState.job_id == job_id).first()
        if state is None:
            raise ValueError("Unknown knowledge source sync job")
        job = db.query(models.BackgroundJob).filter(models.BackgroundJob.id == job_id).first()
        if job is None:
            raise ValueError("Unknown background job")
        if lease_token is not None and (job.lease_token != lease_token or job.status != "running"):
            raise RuntimeError("Knowledge source sync lease lost")
        if state.completed_at or job.status in {"completed", "cancelled"}:
            return {"status": job.status, "revision_id": str(state.revision_id) if state.revision_id else None}
        source = db.query(km.KnowledgeSource).filter(
            km.KnowledgeSource.id == state.source_id, km.KnowledgeSource.user_id == state.user_id,
        ).first()
        if source is None:
            raise ValueError("Knowledge source is unavailable")
        if state.cancel_requested_at or job.cancel_requested_at:
            job.status = "cancelled"
            job.completed_at = utcnow()
            state.phase = "cancelled"
            state.completed_at = utcnow()
            source.active_job_id = None
            db.commit()
            return {"status": "cancelled"}
        if (
            source.config_generation != state.expected_config_generation
            or source.access_epoch != state.expected_source_epoch
        ):
            job.status = "cancelled"
            job.result_json = {"reason": "superseded_configuration"}
            state.error_code = "superseded_configuration"
            state.phase = "cancelled"
            state.completed_at = utcnow()
            source.active_job_id = None
            db.commit()
            return {"status": "cancelled", "reason": "superseded_configuration"}
        if source.paused:
            job.status = "cancelled"
            job.result_json = {"reason": "automatic_updates_paused"}
            job.completed_at = utcnow()
            state.error_code = "automatic_updates_paused"
            state.phase = "cancelled"
            state.completed_at = utcnow()
            source.active_job_id = None
            db.commit()
            return {"status": "cancelled", "reason": "automatic_updates_paused"}
        connection = _owned_connection(db, source.user_id, source.connection_id)
        if connection.credential_generation != state.expected_credential_generation:
            job.status = "cancelled"
            job.result_json = {"reason": "superseded_authorization"}
            job.completed_at = utcnow()
            state.error_code = "superseded_authorization"
            state.phase = "cancelled"
            state.completed_at = utcnow()
            source.active_job_id = None
            db.commit()
            return {"status": "cancelled", "reason": "superseded_authorization"}
        if connection.status != "connected" or source.access_status != "allowed":
            raise ProviderError("provider_authentication_required", "Provider authorization is unavailable", status=409)
        job.status = "running"
        job.started_at = job.started_at or utcnow()
        state.phase = "discovering"
        state.counts_json = {"discovered": 0, "included": 0, "indexed": 0}
        source.status = "syncing"
        db.commit()
        client = provider_client(db, connection)
        roots = _resolved_roots_for_sync(db, source, client, connection.provider)
        documents, counts = client.enumerate(roots)
        state.counts_json = {**counts, "indexed": 0}
        state.phase = "indexing"
        db.commit()
        excluded = {row.remote_file_id for row in db.query(km.KnowledgeSourceExclusion).filter(
            km.KnowledgeSourceExclusion.source_id == source.id
        ).all()}
        versions = []
        imported_ids = {document.remote_id for document in documents}
        seen_ids: set[str] = set()
        base_settings = get_owned(db, source.user_id, source.knowledge_base_id).settings_json
        # Commit only revocations against already-persisted logical documents;
        # no new version/chunk staging exists in this transaction.
        for logical in db.query(km.KnowledgeSourceDocument).filter(
            km.KnowledgeSourceDocument.source_id == source.id
        ).all():
            if logical.remote_file_id not in imported_ids or logical.remote_file_id in excluded:
                if logical.availability == "available":
                    deny_document(db, source.user_id, logical.id, "owner_excluded" if logical.remote_file_id in excluded else "removed_or_inaccessible")
        db.commit()
        for imported in documents:
            if state.cancel_requested_at:
                db.rollback()
                state = db.query(km.KnowledgeSyncState).filter(km.KnowledgeSyncState.job_id == job_id).one()
                job = db.query(models.BackgroundJob).filter(models.BackgroundJob.id == job_id).one()
                source = db.query(km.KnowledgeSource).filter(km.KnowledgeSource.id == state.source_id).one()
                job.status = "cancelled"
                state.phase = "cancelled"
                state.completed_at = utcnow()
                job.completed_at = utcnow()
                source.active_job_id = None
                db.commit()
                return {"status": "cancelled"}
            if imported.remote_id in excluded or imported.remote_id in seen_ids:
                continue
            seen_ids.add(imported.remote_id)
            parsed = parse_document(_parser_filename(imported), imported.content, imported.mime)
            text = parsed.text
            if parsed.truncated:
                raise ProviderError("document_truncated", f"{imported.name} exceeded parser limits; exclude it or reduce its size", status=422)
            logical = db.query(km.KnowledgeSourceDocument).filter(
                km.KnowledgeSourceDocument.source_id == source.id,
                km.KnowledgeSourceDocument.remote_file_id == imported.remote_id,
            ).first()
            if logical is None:
                logical = km.KnowledgeSourceDocument(
                    user_id=source.user_id, knowledge_base_id=source.knowledge_base_id,
                    source_id=source.id, origin_kind=connection.provider,
                    remote_file_id=imported.remote_id,
                )
                db.add(logical)
                db.flush()
            elif logical.availability != "available":
                # Reappearance/reinclude creates a fresh epoch; permanent old
                # tombstones continue to deny old versions and pinned releases.
                logical.current_access_epoch += 1
                logical.availability = "available"
                logical.denial_reason = None
            logical.parent_ids_json = imported.parent_ids
            logical.root_ids_json = imported.root_ids
            logical.drive_id = getattr(client, "bucket", None) if connection.provider == "s3" else roots[0].get("drive_id")
            logical.current_observed_version = imported.provider_version
            version = stage_version(
                db, source.user_id, document=logical, name=imported.name, text=text,
                mime=imported.mime, source_url=imported.source_url,
                provider_version=imported.provider_version,
                provider_modified_at=imported.modified_at, settings=base_settings,
            )
            versions.append(version)
            state.counts_json = {**counts, "indexed": len(versions)}
            db.flush()  # staging stays atomic with activation
        state.phase = "activating"
        db.flush()
        if source.config_generation != state.expected_config_generation or state.cancel_requested_at:
            db.rollback()
            raise ProviderError("sync_superseded", "The sync configuration changed or cancellation was requested", status=409)
        active_pointer = db.query(km.KnowledgeRevisionPointer).filter(
            km.KnowledgeRevisionPointer.user_id == source.user_id,
            km.KnowledgeRevisionPointer.knowledge_base_id == source.knowledge_base_id,
        ).first()
        previous_active_id = active_pointer.active_revision_id if active_pointer else None
        revision = activate_candidates(
            db, source.user_id, knowledge_base_id=source.knowledge_base_id,
            source_id=source.id, candidates=versions, origin_job_id=job.id,
            settings=base_settings,
        )
        source.status = "paused" if source.paused else "ready"
        source.last_content_checked_at = utcnow()
        if revision.id != previous_active_id:
            source.last_content_changed_at = utcnow()
        source.last_reconciled_at = utcnow()
        source.last_error_code = None
        source.last_error_at = None
        source.counts_json = {**counts, "indexed": len(versions)}
        source.active_job_id = None
        _schedule(source)
        state.phase = "completed"
        state.revision_id = revision.id
        state.completed_at = utcnow()
        job.status = "completed"
        job.completed_at = utcnow()
        job.result_json = {
            "source_id": str(source.id), "revision_id": str(revision.id),
            "revision_sequence": revision.sequence, "counts": state.counts_json,
            "mode": state.mode,
        }
        db.commit()
        return job.result_json
    except ProviderError as exc:
        db.rollback()
        # Provider authorization/removal failures must revoke old searchable
        # content even when indexing the rest of the corpus failed.
        state = db.query(km.KnowledgeSyncState).filter(km.KnowledgeSyncState.job_id == job_id).first()
        job = db.query(models.BackgroundJob).filter(models.BackgroundJob.id == job_id).first()
        if state:
            source = db.query(km.KnowledgeSource).filter(km.KnowledgeSource.id == state.source_id).first()
            if source and exc.code in {"provider_access_denied", "provider_authentication_required"}:
                deny_source(db, state.user_id, source.id, exc.code)
                source.status = "blocked"
            elif source:
                source.status = "blocked" if not source.paused else "paused"
                source.last_error_code = exc.code
                source.last_error_at = utcnow()
                source.active_job_id = None
            state.phase = "failed"
            state.error_code = exc.code
            state.completed_at = utcnow()
        if job:
            job.status = "failed"
            job.error = exc.code
            job.result_json = {"error_code": exc.code, "retryable": exc.retryable}
            job.completed_at = utcnow()
        db.commit()
        raise
    except Exception as exc:
        db.rollback()
        state = db.query(km.KnowledgeSyncState).filter(km.KnowledgeSyncState.job_id == job_id).first()
        job = db.query(models.BackgroundJob).filter(models.BackgroundJob.id == job_id).first()
        if state:
            source = db.query(km.KnowledgeSource).filter(km.KnowledgeSource.id == state.source_id).first()
            if source:
                source.status = "blocked" if not source.paused else "paused"
                source.last_error_code = "sync_failed"
                source.last_error_at = utcnow()
                source.active_job_id = None
            state.phase = "failed"
            state.error_code = "sync_failed"
            state.completed_at = utcnow()
        if job:
            job.status = "failed"
            job.error = type(exc).__name__
            job.completed_at = utcnow()
        db.commit()
        raise
    finally:
        db.close()
