"""Immutable workflow versions and explicit authoring-draft identity."""
from __future__ import annotations

import hashlib
import json
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.db import models
from app.schemas.workflow import WorkflowResponse, WorkflowVersionResponse


def canonical_graph_hash(graph: dict) -> str:
    body = json.dumps(graph, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def draft_version(db: Session, workflow_id: UUID) -> models.WorkflowVersion | None:
    workflow = db.get(models.Workflow, workflow_id)
    if workflow is not None and workflow.draft_version_id is not None:
        version = db.get(models.WorkflowVersion, workflow.draft_version_id)
        if version is not None and version.workflow_id == workflow_id:
            return version
    return (
        db.query(models.WorkflowVersion)
        .filter(models.WorkflowVersion.workflow_id == workflow_id)
        .order_by(models.WorkflowVersion.version_number.desc())
        .first()
    )


def version_response(version: models.WorkflowVersion | None) -> WorkflowVersionResponse | None:
    if version is None:
        return None
    if version.graph_hash is None:
        version.graph_hash = canonical_graph_hash(version.graph_json or {})
    return WorkflowVersionResponse.model_validate(version)


def workflow_response(db: Session, workflow: models.Workflow) -> WorkflowResponse:
    draft = draft_version(db, workflow.id)
    serialized = version_response(draft)
    return WorkflowResponse(
        id=workflow.id,
        name=workflow.name,
        description=workflow.description,
        webhook_url=workflow.webhook_url,
        created_at=workflow.created_at,
        updated_at=workflow.updated_at,
        draft_version=serialized,
        draft_revision=workflow.draft_revision,
        latest_version=serialized,
    )


def append_version(
    db: Session,
    workflow: models.Workflow,
    graph: dict,
    *,
    expected_draft_revision: int | None,
    save_as_new_version: bool = False,
    version_kind: str = "authoring",
    provenance: dict | None = None,
    advance_draft: bool = True,
) -> tuple[models.WorkflowVersion, bool]:
    """Append a graph version; ordinary unchanged saves return the selected draft.

    Revision precondition is mandatory whenever supplied by newer clients. Existing
    imports use the same immutable insertion path and never modify graph payloads.
    """
    if expected_draft_revision is not None and workflow.draft_revision != expected_draft_revision:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "DRAFT_CHANGED",
                "message": "The saved draft changed. Reload before saving.",
                "current_draft_revision": workflow.draft_revision,
                "current_draft_version_id": str(workflow.draft_version_id) if workflow.draft_version_id else None,
            },
        )
    draft = draft_version(db, workflow.id)
    digest = canonical_graph_hash(graph)
    if advance_draft and not save_as_new_version and draft is not None and canonical_graph_hash(draft.graph_json or {}) == digest:
        return draft, False
    highest = (
        db.query(func.max(models.WorkflowVersion.version_number))
        .filter(models.WorkflowVersion.workflow_id == workflow.id)
        .scalar()
        or 0
    )
    version = models.WorkflowVersion(
        workflow_id=workflow.id,
        version_number=highest + 1,
        graph_json=graph,
        graph_hash=digest,
        version_kind=version_kind,
        provenance_json=provenance,
    )
    db.add(version)
    db.flush()
    if advance_draft:
        workflow.draft_version_id = version.id
        workflow.draft_revision += 1
    return version, True
