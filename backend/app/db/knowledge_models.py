"""Compatibility re-exports for the consolidated knowledge models."""

from app.db.models import (
    KnowledgeAccessDenial,
    KnowledgeConnection,
    KnowledgeDocumentVersion,
    KnowledgeOAuthAttempt,
    KnowledgeRevision,
    KnowledgeRevisionMember,
    KnowledgeSource,
    KnowledgeSourceCursor,
    KnowledgeSourceDocument,
    KnowledgeSourceExclusion,
    KnowledgeSourceRoot,
    KnowledgeSyncState,
)

__all__ = [
    "KnowledgeAccessDenial",
    "KnowledgeConnection",
    "KnowledgeDocumentVersion",
    "KnowledgeOAuthAttempt",
    "KnowledgeRevision",
    "KnowledgeRevisionMember",
    "KnowledgeSource",
    "KnowledgeSourceCursor",
    "KnowledgeSourceDocument",
    "KnowledgeSourceExclusion",
    "KnowledgeSourceRoot",
    "KnowledgeSyncState",
]
