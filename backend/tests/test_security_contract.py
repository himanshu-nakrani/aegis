"""Security contracts for credentials, chat sessions, redirects, and approvals."""

import base64
import hashlib
import hmac
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app.auth.deps import DEFAULT_DEV_USER_ID
from app.config import settings
from app.db import models
from app.db.database import SessionLocal
from app.main import app
from app.services import chat_session as chat_session_service
from app.services.credentials import encrypt_credential_config, resolve_credential
from app.services.llm_providers import resolve_provider_model
from app.services.url_safety import safe_http_request

client = TestClient(app)

ENCRYPTION_KEY = base64.urlsafe_b64encode(bytes(range(32))).decode("ascii")
OTHER_ENCRYPTION_KEY = base64.urlsafe_b64encode(bytes(reversed(range(32)))).decode("ascii")
MASK = "••••••••"
SENSITIVE_HEADERS = {
    "Authorization": "Bearer redirect-canary",
    "Proxy-Authorization": "Basic proxy-canary",
    "X-Api-Key": "api-key-canary",
    "Cookie": "session=cookie-canary",
}


def _credential_named(name):
    db = SessionLocal()
    try:
        return db.query(models.Credential).filter(models.Credential.name == name).first()
    finally:
        db.close()


@pytest.mark.xfail(
    strict=True,
    reason=(
        "Observed plaintext persistence with missing/invalid keys; the missing-key "
        "secure contract directly conflicts with test_mvp2_foundation.py::"
        "test_credential_secret_plaintext_without_key."
    ),
)
@pytest.mark.parametrize(
    ("key", "name"),
    [
        pytest.param("", "security-contract-missing-key", id="missing-key"),
        pytest.param("not-a-valid-fernet-key", "security-contract-invalid-key", id="invalid-key"),
    ],
)
def test_general_credential_write_requires_valid_encryption_key(monkeypatch, key, name):
    """A general credential write must not degrade to plaintext at rest."""
    monkeypatch.setattr(settings, "app_encryption_key", key)
    plaintext = "plaintext-canary-must-not-be-stored"

    response = client.post(
        "/api/credentials",
        json={"name": name, "type": "openai", "config": {"api_key": plaintext}},
    )
    row = _credential_named(name)

    assert row is None, (
        f"write returned {response.status_code} and persisted {row.config if row else None!r}"
    )
    assert not 200 <= response.status_code < 300, response.text
    assert plaintext not in response.text


@pytest.mark.parametrize(
    ("value", "name"),
    [
        pytest.param(12345, "security-contract-integer-secret", id="integer"),
        pytest.param(True, "security-contract-boolean-secret", id="boolean"),
    ],
)
@pytest.mark.xfail(
    strict=True,
    reason="Observed non-string secrets persisted and returned unmasked by credential writes.",
)
def test_non_string_secret_is_never_stored_or_returned_unmasked(monkeypatch, value, name):
    monkeypatch.setattr(settings, "app_encryption_key", ENCRYPTION_KEY)

    response = client.post(
        "/api/credentials",
        json={"name": name, "type": "openai", "config": {"api_key": value}},
    )
    row = _credential_named(name)

    if 200 <= response.status_code < 300:
        assert row is not None
        assert row.config["api_key"] != value
        assert response.json()["config"]["api_key"] == MASK
    else:
        assert 400 <= response.status_code < 500, response.text
        assert row is None
    assert str(value) not in response.text


@pytest.mark.xfail(
    strict=True,
    reason="Observed a legacy non-string secret scalar returned unmasked by credential list.",
)
def test_non_string_secret_is_masked_when_listing_legacy_credential(monkeypatch):
    """Legacy malformed rows must not make the list endpoint disclose a scalar."""
    monkeypatch.setattr(settings, "app_encryption_key", ENCRYPTION_KEY)
    credential_id = "20000000-0000-0000-0000-000000000001"
    db = SessionLocal()
    try:
        db.add(
            models.Credential(
                id=credential_id,
                user_id=DEFAULT_DEV_USER_ID,
                name="security-contract-legacy-non-string",
                type="openai",
                config={"api_key": 987654321, "base_url": "https://api.openai.com"},
            )
        )
        db.commit()
    finally:
        db.close()

    response = client.get("/api/credentials")

    assert response.status_code == 200, response.text
    item = next(item for item in response.json() if item["id"] == credential_id)
    assert item["config"]["api_key"] == MASK
    assert "987654321" not in response.text


def _assert_explicit_credential_never_uses_ambient_key(data):
    try:
        resolved = resolve_provider_model(
            data,
            {"_user_id": str(DEFAULT_DEV_USER_ID)},
        )
    except ValueError as exc:
        assert "credential" in str(exc).lower()
    else:
        assert not resolved.api_key, "an explicit unusable credential fell back to an ambient key"


@pytest.mark.xfail(
    strict=True,
    reason="Observed an explicit missing provider credential resolve to the ambient API key.",
)
def test_missing_explicit_provider_credential_does_not_use_ambient_key(monkeypatch):
    monkeypatch.setattr(settings, "openai_api_key", "ambient-key-must-not-be-used")
    monkeypatch.setattr(settings, "app_encryption_key", ENCRYPTION_KEY)

    _assert_explicit_credential_never_uses_ambient_key(
        {
            "provider": "openai",
            "model": "gpt-4.1-mini",
            "credentialId": "21000000-0000-0000-0000-000000000001",
        }
    )


@pytest.mark.xfail(
    strict=True,
    reason="Observed an undecryptable explicit provider credential resolve to the ambient API key.",
)
def test_undecryptable_explicit_provider_credential_does_not_use_ambient_key(monkeypatch):
    monkeypatch.setattr(settings, "openai_api_key", "ambient-key-must-not-be-used")
    monkeypatch.setattr(settings, "app_encryption_key", ENCRYPTION_KEY)
    credential_id = "21000000-0000-0000-0000-000000000002"
    db = SessionLocal()
    try:
        db.add(
            models.Credential(
                id=credential_id,
                user_id=DEFAULT_DEV_USER_ID,
                name="security-contract-undecryptable-provider",
                type="openai",
                config=encrypt_credential_config({"api_key": "bound-secret"}),
            )
        )
        db.commit()
    finally:
        db.close()
    monkeypatch.setattr(settings, "app_encryption_key", OTHER_ENCRYPTION_KEY)

    _assert_explicit_credential_never_uses_ambient_key(
        {
            "provider": "openai",
            "model": "gpt-4.1-mini",
            "credentialId": credential_id,
        }
    )


def _add_chat_deployment(workflow_id, version_id, deployment_id, token_hash, revoked_at=None):
    db = SessionLocal()
    try:
        db.add(
            models.Workflow(
                id=workflow_id,
                user_id=DEFAULT_DEV_USER_ID,
                name="security-contract-chat",
                published_version_id=version_id,
            )
        )
        db.add(
            models.WorkflowVersion(
                id=version_id,
                workflow_id=workflow_id,
                version_number=1,
                graph_json={"nodes": [], "edges": []},
            )
        )
        db.add(
            models.WorkflowDeployment(
                id=deployment_id,
                workflow_id=workflow_id,
                version_id=version_id,
                chat_token_hash=token_hash,
                chat_token_expires_at=datetime(2100, 1, 1, tzinfo=timezone.utc),
                chat_token_revoked_at=revoked_at,
            )
        )
        db.commit()
    finally:
        db.close()


def _legacy_chat_token(deployment_id, workflow_id, version_id):
    """Correctly sign a pre-fingerprint session with the dedicated app key."""
    claims = {
        "dep": deployment_id,
        "wf": workflow_id,
        "ver": version_id,
        "sid": "fixed-legacy-session-id",
        "iat": 1_767_225_600,
        "exp": 4_102_444_800,
    }
    payload = base64.urlsafe_b64encode(
        json.dumps(claims, separators=(",", ":")).encode()
    ).rstrip(b"=").decode("ascii")
    signature = hmac.new(
        settings.app_encryption_key.encode(), payload.encode(), hashlib.sha256
    ).hexdigest()
    return f"{payload}.{signature}"


def _capture_chat_invoke(monkeypatch):
    calls = []

    async def fake_invoke(*args, **kwargs):
        calls.append((args, kwargs))
        return {"status": "completed", "output": "unexpected-invoke"}

    monkeypatch.setattr("app.api.chat.invoke_and_wait", fake_invoke)
    return calls


@pytest.mark.xfail(
    strict=True,
    reason="Observed a correctly signed session without th reach invoke instead of returning 401.",
)
def test_chat_session_without_token_fingerprint_is_rejected(monkeypatch):
    monkeypatch.setattr(settings, "app_encryption_key", ENCRYPTION_KEY)
    monkeypatch.setattr(settings, "aegis_api_key", "different-account-key")
    monkeypatch.setattr(
        chat_session_service, "time", SimpleNamespace(time=lambda: 1_767_225_600)
    )
    workflow_id = "22000000-0000-0000-0000-000000000001"
    version_id = "22000000-0000-0000-0000-000000000002"
    deployment_id = "22000000-0000-0000-0000-000000000003"
    token_hash = hashlib.sha256(b"current-chat-token").hexdigest()
    _add_chat_deployment(workflow_id, version_id, deployment_id, token_hash)
    calls = _capture_chat_invoke(monkeypatch)
    token = _legacy_chat_token(deployment_id, workflow_id, version_id)

    response = client.post(
        "/v1/chat/invoke",
        json={"input": "hello"},
        headers={"X-Aegis-Chat-Session": token},
    )

    assert response.status_code == 401, response.text
    assert calls == []


@pytest.mark.xfail(
    strict=True,
    reason="Observed a legacy session without th accepted after rotation reset revoked_at.",
)
def test_legacy_chat_session_dies_when_chat_token_rotates(monkeypatch):
    monkeypatch.setattr(settings, "app_encryption_key", ENCRYPTION_KEY)
    monkeypatch.setattr(settings, "aegis_api_key", "different-account-key")
    monkeypatch.setattr(
        chat_session_service, "time", SimpleNamespace(time=lambda: 1_767_225_600)
    )
    workflow_id = "22000000-0000-0000-0000-000000000011"
    version_id = "22000000-0000-0000-0000-000000000012"
    deployment_id = "22000000-0000-0000-0000-000000000013"
    old_hash = hashlib.sha256(b"old-chat-token").hexdigest()
    _add_chat_deployment(
        workflow_id,
        version_id,
        deployment_id,
        old_hash,
        revoked_at=datetime(2026, 1, 2, tzinfo=timezone.utc),
    )
    monkeypatch.setattr(
        "app.services.deployments.secrets",
        SimpleNamespace(token_urlsafe=lambda _size: "fixed-new-chat-token"),
    )

    rotated = client.post(
        f"/api/workflows/{workflow_id}/deploy/credentials/chat_token"
    )
    assert rotated.status_code == 200, rotated.text
    db = SessionLocal()
    try:
        deployment = db.get(models.WorkflowDeployment, deployment_id)
        assert deployment.chat_token_revoked_at is None
        assert deployment.chat_token_hash != old_hash
    finally:
        db.close()

    calls = _capture_chat_invoke(monkeypatch)
    token = _legacy_chat_token(deployment_id, workflow_id, version_id)
    response = client.post(
        "/v1/chat/invoke",
        json={"input": "hello"},
        headers={"X-Aegis-Chat-Session": token},
    )

    assert response.status_code == 401, response.text
    assert calls == []


def _public_http_fakes(monkeypatch):
    monkeypatch.setattr("app.services.url_safety.validate_http_url", lambda url: url)
    monkeypatch.setattr(
        "app.services.url_safety.resolve_public_ip",
        lambda _hostname, _port: "93.184.216.34",
    )


async def _redirect_requests(start_url, location, max_body_bytes):
    requests = []

    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(307, headers={"location": location})
        return httpx.Response(200, content=b"ok")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        response = await safe_http_request(
            http,
            "GET",
            start_url,
            headers=dict(SENSITIVE_HEADERS),
            max_body_bytes=max_body_bytes,
        )
    assert response.status_code == 200
    assert len(requests) == 2
    return requests


@pytest.mark.xfail(
    strict=True,
    reason="Observed X-Api-Key and Cookie retained on origin-changing redirects in both response modes.",
)
@pytest.mark.parametrize("max_body_bytes", [None, 1024], ids=["buffered", "streamed"])
@pytest.mark.parametrize(
    ("start_url", "location"),
    [
        pytest.param(
            "https://api.example.com/start",
            "https://other.example.net/final",
            id="cross-origin",
        ),
        pytest.param(
            "https://api.example.com/start",
            "http://api.example.com/final",
            id="https-downgrade",
        ),
    ],
)
@pytest.mark.asyncio
async def test_origin_changing_redirect_strips_sensitive_headers(
    monkeypatch, start_url, location, max_body_bytes
):
    _public_http_fakes(monkeypatch)

    requests = await _redirect_requests(start_url, location, max_body_bytes)

    for name, value in SENSITIVE_HEADERS.items():
        assert requests[0].headers.get(name) == value
        assert name not in requests[1].headers, f"{name} leaked across the redirect"


@pytest.mark.parametrize("max_body_bytes", [None, 1024], ids=["buffered", "streamed"])
@pytest.mark.asyncio
async def test_same_origin_redirect_preserves_sensitive_headers(monkeypatch, max_body_bytes):
    """Control: origin validation must not strip credentials unnecessarily."""
    _public_http_fakes(monkeypatch)

    requests = await _redirect_requests(
        "https://api.example.com/start",
        "https://api.example.com/final",
        max_body_bytes,
    )

    for name, value in SENSITIVE_HEADERS.items():
        assert requests[1].headers.get(name) == value


@pytest.mark.xfail(
    strict=True,
    reason="Observed user plaintext beginning v1: treated as ciphertext instead of round-tripped.",
)
def test_user_plaintext_with_v1_prefix_round_trips(monkeypatch):
    monkeypatch.setattr(settings, "app_encryption_key", ENCRYPTION_KEY)
    plaintext = "v1:user-plaintext-not-a-ciphertext"
    name = "security-contract-v1-plaintext"

    response = client.post(
        "/api/credentials",
        json={"name": name, "type": "openai", "config": {"api_key": plaintext}},
    )

    assert response.status_code == 200, response.text
    assert response.json()["config"]["api_key"] == MASK
    row = _credential_named(name)
    assert row is not None
    stored = row.config["api_key"]
    assert stored.startswith("v1:") and stored != plaintext
    assert resolve_credential(row)["api_key"] == plaintext


class _TrackingStream(httpx.AsyncByteStream):
    def __init__(self, content):
        self.content = content
        self.bytes_read = 0

    async def __aiter__(self):
        self.bytes_read += len(self.content)
        yield self.content


@pytest.mark.xfail(
    strict=True,
    reason="Observed the redirect branch buffer its full response body beyond max_body_bytes.",
)
@pytest.mark.asyncio
async def test_redirect_body_is_not_buffered_beyond_max_body_bytes(monkeypatch):
    _public_http_fakes(monkeypatch)
    redirect_body = _TrackingStream(b"0123456789")
    requests = []

    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(
                307,
                headers={"location": "https://api.example.com/final"},
                stream=redirect_body,
            )
        return httpx.Response(200, content=b"ok")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        response = await safe_http_request(
            http,
            "GET",
            "https://api.example.com/start",
            max_body_bytes=4,
        )

    assert response.status_code == 200
    assert redirect_body.bytes_read <= 4


@pytest.mark.asyncio
async def test_response_body_after_redirect_respects_max_body_bytes(monkeypatch):
    _public_http_fakes(monkeypatch)
    requests = []

    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(
                307, headers={"location": "https://api.example.com/final"}
            )
        return httpx.Response(200, content=b"0123456789")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        response = await safe_http_request(
            http,
            "GET",
            "https://api.example.com/start",
            max_body_bytes=4,
        )

    assert response.status_code == 200
    assert response.content == b"0123"


@pytest.mark.xfail(
    strict=True,
    reason="Observed missing/malformed run identity auto-approve outside the node-test harness.",
)
@pytest.mark.parametrize(
    "context_ref",
    [None, {"_run_id": "not-a-uuid"}],
    ids=["missing-run-id", "malformed-run-id"],
)
@pytest.mark.asyncio
async def test_human_approval_without_valid_run_identity_fails_closed(
    monkeypatch, context_ref
):
    from app.services import node_handlers
    from app.services.approval_service import HumanApprovalDenied

    async def unexpected_approval_backend(*_args, **_kwargs):
        raise AssertionError("approval backend must not be reached without run identity")

    monkeypatch.setattr(node_handlers, "park_approval", unexpected_approval_backend)
    monkeypatch.setattr(node_handlers, "wait_for_approval", unexpected_approval_backend)
    approval = node_handlers._make_human_approval_fn(
        "review",
        "fixed review",
        "human_approval",
        context_ref=context_ref,
    )

    with pytest.raises((ValueError, RuntimeError, HumanApprovalDenied), match="run|approval"):
        await approval("payload")


def test_unhandled_exception_response_hides_canary(monkeypatch):
    canary = "canary-unhandled-exception-must-not-leak"
    monkeypatch.setattr("app.main.check_database", lambda: True)

    def raise_canary():
        raise RuntimeError(f"database failed: {canary}")

    monkeypatch.setattr("app.main._health_db_counts", raise_canary)
    unauthenticated_client = TestClient(app, raise_server_exceptions=False)
    try:
        response = unauthenticated_client.get("/health")
    finally:
        unauthenticated_client.close()

    assert response.status_code == 500
    assert response.json() == {"detail": "Internal server error"}
    assert canary not in response.text
