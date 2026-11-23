"""Multimodal knowledge ingestion: real Gemini output, explicit failure, citations."""

from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.db import models
from app.db.database import SessionLocal
from app.main import app
from app.services.documents import (
    MAX_MEDIA_GENERATED_CHARS,
    MediaConfigurationError,
    MediaProcessingError,
    parse_document,
)
from app.services.embeddings import _hashing_vector

client = TestClient(app)


def _fake_gemini(monkeypatch, text="Description\nA red fire truck with the label Station 9.", *, finish="STOP"):
    calls = []

    class _Models:
        def generate_content(self, **kwargs):
            calls.append(kwargs)
            return SimpleNamespace(
                text=text,
                candidates=[SimpleNamespace(finish_reason=finish)],
                usage_metadata=None,
            )

    class _Client:
        def __init__(self, **_kwargs):
            self.models = _Models()

    monkeypatch.setattr("app.config.settings.google_api_key", "configured-key")
    monkeypatch.setattr("app.config.settings.gemini_model", "gemini-2.5-flash")
    monkeypatch.setattr("google.genai.Client", _Client)
    monkeypatch.setattr("app.services.embeddings.embed_text", lambda value: _hashing_vector(value))
    return calls


def test_media_requires_configuration_not_hash_content(monkeypatch):
    monkeypatch.setattr("app.config.settings.google_api_key", "")
    with pytest.raises(MediaConfigurationError, match="GOOGLE_API_KEY"):
        parse_document("meeting.mp3", b"actual audio bytes", "audio/mpeg")
    with pytest.raises(ValueError, match="Unsupported image MIME"):
        parse_document("picture.gif", b"GIF89a", "image/gif")


def test_media_uses_inline_gemini_content_and_preserves_tuple_api(monkeypatch):
    calls = _fake_gemini(monkeypatch)
    parsed = parse_document("station.png", b"actual image bytes", "image/png")
    text, truncated = parsed
    assert text.startswith("Description")
    assert truncated is False
    assert parsed.media_kind == "image"
    assert parsed.processing_model == "gemini-2.5-flash"
    media_part = calls[0]["contents"][1]
    assert media_part.inline_data.data == b"actual image bytes"
    assert media_part.inline_data.mime_type == "image/png"


def test_empty_model_result_is_failure(monkeypatch):
    _fake_gemini(monkeypatch, text="")
    with pytest.raises(MediaProcessingError, match="no searchable text"):
        parse_document("meeting.wav", b"actual audio bytes", "audio/wav")


def test_media_output_is_bounded_and_marked_truncated(monkeypatch):
    _fake_gemini(monkeypatch, text="x" * (MAX_MEDIA_GENERATED_CHARS + 100), finish="MAX_TOKENS")
    parsed = parse_document("lecture.mp4", b"actual video bytes", "video/mp4")
    assert len(parsed.text) <= MAX_MEDIA_GENERATED_CHARS
    assert parsed.truncated is True


def test_library_media_upload_is_searchable_with_source_citations(monkeypatch):
    _fake_gemini(monkeypatch, text="Description\nThe evacuation map marks Assembly Point Falcon.")
    created = client.post("/api/knowledge", json={"name": "Emergency media"})
    base_id = created.json()["id"]
    uploaded = client.post(
        f"/api/knowledge/{base_id}/documents/upload",
        files={"file": ("map.png", b"actual image bytes", "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    result = uploaded.json()
    assert result["media_kind"] == "image"
    assert result["processing_model"] == "gemini-2.5-flash"
    assert result["chunks_created"] > 0

    queried = client.post(
        f"/api/knowledge/{base_id}/query",
        json={"query": "Assembly Point Falcon", "method": "keyword"},
    )
    assert queried.status_code == 200, queried.text
    citation = queried.json()["citations"][0]
    assert citation["source_name"] == "map.png"
    assert citation["source_mime"] == "image/png"
    assert citation["media_kind"] == "image"
    assert citation["char_start"] == 0
    assert "Assembly Point Falcon" in citation["text"]
    assert queried.json()["results"][0]["source_mime"] == "image/png"


def test_missing_gemini_key_upload_creates_no_documents(monkeypatch):
    monkeypatch.setattr("app.config.settings.google_api_key", "")
    created = client.post("/api/knowledge", json={"name": "Unavailable media"})
    base_id = created.json()["id"]
    response = client.post(
        f"/api/knowledge/{base_id}/documents/upload",
        files={"file": ("audio.mp3", b"actual audio bytes", "audio/mpeg")},
    )
    assert response.status_code == 503
    assert "No description or transcript was generated" in response.json()["detail"]
    assert client.get(f"/api/knowledge/{base_id}/documents").json() == []


def test_unowned_library_is_rejected_before_media_processing(monkeypatch):
    calls = _fake_gemini(monkeypatch)
    other_user = uuid4()
    db = SessionLocal()
    try:
        base = models.KnowledgeBase(user_id=other_user, name="Other owner", settings_json={})
        db.add(base)
        db.commit()
        other_id = base.id
    finally:
        db.close()
    response = client.post(
        f"/api/knowledge/{other_id}/documents/upload",
        files={"file": ("private.png", b"private image bytes", "image/png")},
    )
    assert response.status_code == 404
    assert calls == []
