"""Deterministic connector adapter/parser and immutable access fixtures.

No provider network calls are made. Tests import the new model module directly;
parent-owned conftest imports it for suite-wide metadata registration.
"""
from __future__ import annotations

import hashlib
import hmac
import json
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from sqlalchemy.orm import Session

from app.db import knowledge_models as km
from app.db import models
from app.db.database import SessionLocal
from app.services.knowledge_provider_clients import (
    GoogleDriveClient,
    NotionClient,
    ProviderError,
    S3Client,
    S3Credentials,
    parse_drive_identifier,
    parse_notion_page,
    pkce_pair,
)
from app.services.knowledge_revisions import (
    activate_candidates,
    assert_revision_allowed,
    deny_document,
    deny_source,
    query_revision,
    reauthorize_source,
    stage_version,
)

USER = UUID("00000000-0000-0000-0000-000000000001")


@pytest.fixture
def db():
    session = SessionLocal()
    try:
        yield session
    finally:
        session.rollback()
        session.close()


def _drive_item(file_id: str, name: str, mime: str, *, parents=None, version="1"):
    return {
        "id": file_id,
        "name": name,
        "mimeType": mime,
        "parents": parents or ["folder"],
        "version": version,
        "modifiedTime": "2026-01-01T00:00:00Z",
        "capabilities": {"canDownload": True},
        "trashed": False,
        "webViewLink": f"https://drive.google.com/file/d/{file_id}/view",
    }


def test_drive_identifier_is_fixed_provider_not_arbitrary_url():
    assert parse_drive_identifier("https://drive.google.com/file/d/abc_123/view?usp=sharing") == "abc_123"
    assert parse_drive_identifier("https://docs.google.com/document/d/doc_456/edit") == "doc_456"
    with pytest.raises(ProviderError) as error:
        parse_drive_identifier("https://attacker.example/file/d/secret")
    assert error.value.code == "invalid_drive_selection"


def test_pkce_s256_verifies_rfc_transformation():
    verifier, challenge = pkce_pair()
    assert 43 <= len(verifier) <= 128
    import base64
    expected = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    assert challenge == expected
    assert verifier != challenge


def test_drive_recursive_paging_overlap_and_shortcuts(monkeypatch):
    client = GoogleDriveClient("fixture-access-token")
    folder = _drive_item("root", "Root", "application/vnd.google-apps.folder")
    page_calls = []
    pages = {
        ("root", None): {
            "files": [
                _drive_item("shared", "Shared", "text/plain"),
                _drive_item("child", "Child", "application/vnd.google-apps.folder"),
                _drive_item("shortcut", "Shortcut", "application/vnd.google-apps.shortcut"),
            ],
            "nextPageToken": "next",
        },
        ("root", "next"): {"files": [], "nextPageToken": None},
        ("child", None): {
            "files": [
                _drive_item("shared", "Shared renamed", "text/plain", parents=["child"]),
                _drive_item("sheet", "Sheet", "application/vnd.google-apps.spreadsheet"),
            ]
        },
    }

    def list_children(folder_id, *, drive_id, page_token=None):
        page_calls.append((folder_id, page_token))
        return dict(pages[(folder_id, page_token)])

    imported = []

    def import_file(metadata, root_ids):
        imported.append((metadata["id"], set(root_ids)))
        return metadata

    monkeypatch.setattr(client, "list_children", list_children)
    monkeypatch.setattr(client, "import_file", import_file)
    docs, counts = client.enumerate([{"id": "root", "kind": "folder", "metadata": folder, "drive_id": None}])
    assert ("root", "next") in page_calls  # empty terminal page is still followed correctly
    assert len(docs) == 1
    assert imported == [("shared", {"root"})]
    assert counts["unsupported"] == 1
    assert counts["shortcuts"] == 1


def test_drive_download_requires_stable_version(monkeypatch):
    client = GoogleDriveClient("fixture")
    metadata = _drive_item("doc", "Doc", "text/plain", version="1")
    monkeypatch.setattr(client, "metadata", lambda _: {**metadata, "version": "2"})
    with pytest.raises(ProviderError) as error:
        client.import_file(metadata, ["root"])
    assert error.value.code == "file_changed_during_download"


def test_notion_recursive_blocks_and_page_parser(monkeypatch):
    page_id = "0123456789abcdef0123456789abcdef"
    assert parse_notion_page(f"https://www.notion.so/Page-{page_id}") == page_id
    with pytest.raises(ProviderError):
        parse_notion_page("https://example.com/0123456789abcdef0123456789abcdef")
    client = NotionClient("server-secret")
    responses = {
        page_id: {
            "results": [
                {"id": "b1", "type": "paragraph", "paragraph": {"rich_text": [{"plain_text": "Hello"}]}, "has_children": False},
                {"id": "b2", "type": "child_page", "child_page": {"title": "Nested"}, "has_children": True},
            ],
            "has_more": False,
        },
        "b2": {
            "results": [{"id": "b3", "type": "paragraph", "paragraph": {"rich_text": [{"plain_text": "World"}]}, "has_children": False}],
            "has_more": False,
        },
    }
    monkeypatch.setattr(client, "_blocks", lambda block_id: responses[block_id]["results"])
    docs, _ = client.enumerate([{"id": page_id, "name": "Page", "metadata": {}, "recursive": True}])
    assert docs[0].content.decode() == "Hello\nNested\nWorld"


def test_s3_sigv4_request_is_fixed_host_and_signed(monkeypatch):
    client = S3Client(S3Credentials("AKID", "secret"), "fixture-bucket", "us-west-2")
    observed = {}

    def fake_request(url, **kwargs):
        observed["url"] = url
        observed["headers"] = kwargs["headers"]
        return (b"<ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><IsTruncated>false</IsTruncated></ListBucketResult>", {}, 200)

    monkeypatch.setattr("app.services.knowledge_provider_clients._request", fake_request)
    client.validate()
    assert observed["url"].startswith("https://fixture-bucket.s3.us-west-2.amazonaws.com/")
    assert observed["headers"]["Authorization"].startswith("AWS4-HMAC-SHA256 Credential=AKID/")
    assert "Signature=" in observed["headers"]["Authorization"]
    assert observed["headers"]["host"] == "fixture-bucket.s3.us-west-2.amazonaws.com"


@pytest.fixture
def library(db: Session):
    row = models.KnowledgeBase(user_id=USER, name="Connector fixture", settings_json={})
    connection = km.KnowledgeConnection(
        user_id=USER, provider="notion", oauth_client_identity="notion",
        google_sub="integration", status="connected", encrypted_token_json="v1:not-decrypted-by-read-tests",
    )
    db.add_all([row, connection])
    db.flush()
    source = km.KnowledgeSource(user_id=USER, knowledge_base_id=row.id, connection_id=connection.id)
    db.add(source)
    db.flush()
    document = km.KnowledgeSourceDocument(
        user_id=USER, knowledge_base_id=row.id, source_id=source.id,
        remote_file_id="page", availability="available",
    )
    db.add(document)
    db.flush()
    assert document.source_id == source.id
    db.commit()
    return row, source, document


def _activate(db, base, source, document, text="alpha retrievable text"):
    version = stage_version(
        db, USER, document=document, name="Page", text=text, mime="text/plain", source_url=None,
        settings=base.settings_json,
    )
    revision = activate_candidates(
        db, USER, knowledge_base_id=base.id, source_id=source.id, candidates=[version],
        settings=base.settings_json,
    )
    db.commit()
    return version, revision


def test_revision_staging_is_not_visible_until_sealed(db, library):
    base, source, document = library
    version = stage_version(
        db, USER, document=document, name="Page", text="staged alpha", mime="text/plain",
        source_url=None, settings={},
    )
    # Version-owned chunks exist, but no member/revision exposes them before sealing.
    assert db.query(models.KnowledgeDocument).filter_by(document_version_id=version.id).count() > 0
    assert db.query(km.KnowledgeRevision).filter_by(knowledge_base_id=base.id).count() == 0
    db.rollback()
    _, revision = _activate(db, base, source, document)
    result = query_revision(db, USER, revision.id, query="alpha", method="keyword")
    assert len(result["results"]) == 1
    assert result["citations"][0]["revision_id"] == str(revision.id)


def test_revision_noop_reuses_active_and_edit_creates_new(db, library):
    base, source, document = library
    _, first = _activate(db, base, source, document)
    _, second = _activate(db, base, source, document)
    assert second.id == first.id
    version, third = _activate(db, base, source, document, text="beta changed")
    assert third.id != first.id
    assert third.sequence == first.sequence + 1
    assert third.chunk_count == version.chunk_count


def test_document_denial_blocks_every_revision_and_new_epoch_does_not_revive_old(db, library):
    base, source, document = library
    old_version, old_revision = _activate(db, base, source, document, text="old private text")
    deny_document(db, USER, document.id, "owner_excluded")
    db.commit()
    with pytest.raises(Exception) as error:
        query_revision(db, USER, old_revision.id, query="private")
    assert error.value.detail["code"] == "knowledge_revision_revoked"
    reauthorize_source(db, USER, source.id)
    db.commit()
    new_version, new_revision = _activate(db, base, source, document, text="new authorized text")
    assert new_version.source_access_epoch > old_version.source_access_epoch
    assert query_revision(db, USER, new_revision.id, query="authorized")["results"]
    with pytest.raises(Exception):
        assert_revision_allowed(db, USER, old_revision.id)


def test_source_disconnect_denies_unrelated_filters_and_receipt_expiry_fails_closed(db, library):
    base, source, document = library
    _, revision = _activate(db, base, source, document)
    document = db.get(km.KnowledgeSourceDocument, document.id)
    document.access_valid_until = datetime.now(timezone.utc) - timedelta(seconds=1)
    db.commit()
    with pytest.raises(Exception) as error:
        query_revision(db, USER, revision.id, query="unrelated", tags=["not-present"])
    assert error.value.detail["code"] == "knowledge_access_unverified"
    document.access_valid_until = datetime.now(timezone.utc) + timedelta(minutes=15)
    deny_source(db, USER, source.id, "source_disconnected")
    source.status = "disconnected"
    db.commit()
    with pytest.raises(Exception) as error:
        assert_revision_allowed(db, USER, revision.id)
    assert error.value.detail["code"] == "knowledge_revision_revoked"


def test_owner_scope_enforced_for_revision_and_version(db, library):
    base, source, document = library
    _, revision = _activate(db, base, source, document)
    with pytest.raises(Exception) as error:
        assert_revision_allowed(db, uuid4(), revision.id)
    assert error.value.status_code == 404
