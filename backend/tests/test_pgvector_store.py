"""pgvector save, search, and delete on a migrated PostgreSQL database.

``:name::vector`` is not a server cast under this driver stack. The test
turns the flag on explicitly; the default stays off.
"""

import uuid

import pytest

from app.config import Settings, settings
from app.db import models
from app.db.database import SessionLocal
from app.services.embeddings import _hashing_vector
from app.services.vector_stores import PgVectorStore, get_vector_store, pgvector_available

pytestmark = pytest.mark.postgresql


def _make_workflow_row(db) -> models.Workflow:
    row = models.Workflow(user_id=uuid.uuid4(), name=f"pgvec-{uuid.uuid4()}")
    db.add(row)
    db.flush()
    return row


def test_pgvector_disabled_by_default_skips_the_index(monkeypatch):
    # The field default is the contract. The live value may already be true
    # when this suite runs with PGVECTOR_ENABLED set.
    assert Settings.model_fields["pgvector_enabled"].default is False
    monkeypatch.setattr(settings, "pgvector_enabled", False)
    monkeypatch.setattr(settings, "vector_store", "auto")
    db = SessionLocal()
    try:
        assert pgvector_available(db) is False
        assert get_vector_store(db) is None
    finally:
        db.close()


def test_pgvector_save_search_delete(monkeypatch):
    monkeypatch.setattr("app.config.settings.pgvector_enabled", True)
    monkeypatch.setattr("app.config.settings.vector_store", "auto")
    db = SessionLocal()
    try:
        assert pgvector_available(db) is True
        wf = _make_workflow_row(db)
        other = _make_workflow_row(db)
        near = models.KnowledgeDocument(workflow_id=wf.id, title="near", text="a")
        far = models.KnowledgeDocument(workflow_id=wf.id, title="far", text="b")
        noise = models.KnowledgeDocument(workflow_id=other.id, title="noise", text="c")
        db.add_all([near, far, noise])
        db.flush()

        store = get_vector_store(db)
        assert isinstance(store, PgVectorStore)
        query = _hashing_vector("alpha beta gamma")
        store.store(db, near.id, _hashing_vector("alpha beta gamma epsilon"))
        store.store(db, far.id, _hashing_vector("zebra yak xylophone"))
        store.store(db, noise.id, query)

        hits = store.search(db, query, wf.id, top_k=2)
        assert [hit["document_id"] for hit in hits] == [str(near.id), str(far.id)]
        assert hits[0]["distance"] < hits[1]["distance"]

        scoped = store.search(db, query, wf.id, top_k=2, member_ids={str(near.id)})
        assert [hit["document_id"] for hit in scoped] == [str(near.id)]

        store.delete(db, near.id)
        hits = store.search(db, query, wf.id, top_k=2)
        assert [hit["document_id"] for hit in hits] == [str(far.id)]
        db.rollback()
    finally:
        db.close()
