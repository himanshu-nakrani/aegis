"""Discovery, ownership and installation APIs for declarative community nodes."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.db.database import get_db
from app.schemas.marketplace import (
    PluginDetail,
    PluginDraftCreate,
    PluginDraftUpdate,
    PluginDraftView,
    PluginInstallRequest,
    PluginInstallationUpdate,
    PluginInstallationView,
    PluginSummary,
    PluginUpgradeRequest,
)
from app.services import plugin_marketplace as marketplace
from app.services.plugin_marketplace import (
    PluginConflict,
    PluginError,
    PluginNotFound,
)


router = APIRouter(prefix="/api/plugins", tags=["plugins"])


def _http_error(exc: PluginError) -> HTTPException:
    status = 404 if isinstance(exc, PluginNotFound) else 409 if isinstance(exc, PluginConflict) else 400
    return HTTPException(status_code=status, detail=str(exc))


def _parse_release_id(value: str | None) -> UUID | None:
    if value is None:
        return None
    try:
        return UUID(value)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="release_id must be a UUID") from exc


@router.get("", response_model=list[PluginSummary])
def list_plugins(
    search: str | None = Query(default=None, max_length=200),
    category: str | None = Query(default=None, max_length=48),
    limit: int = Query(default=100, ge=1, le=200),
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    """List globally published packages, augmented with this user's install state."""
    return marketplace.list_published_plugins(
        db, user_id, search=search, category=category, limit=limit
    )


@router.get("/categories")
def list_plugin_categories(db: Session = Depends(get_db)):
    from app.db.marketplace_models import CommunityPlugin

    categories = [
        row[0]
        for row in db.query(CommunityPlugin.category)
        .filter(CommunityPlugin.published_manifest_json.is_not(None))
        .distinct()
        .order_by(CommunityPlugin.category)
        .all()
    ]
    return {"categories": categories}


@router.get("/installed", response_model=list[PluginInstallationView])
def list_installed_plugins(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    from app.db.marketplace_models import PluginInstallation

    try:
        rows = db.query(PluginInstallation).filter(
            PluginInstallation.user_id == user_id
        ).order_by(PluginInstallation.installed_at.desc()).all()
        return [marketplace.installation_view(db, row) for row in rows]
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.get("/drafts", response_model=list[PluginDraftView])
def list_plugin_drafts(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    from app.db.marketplace_models import CommunityPlugin

    rows = db.query(CommunityPlugin).filter(
        CommunityPlugin.publisher_id == user_id
    ).order_by(CommunityPlugin.updated_at.desc()).all()
    return [marketplace.draft_view(row) for row in rows]


@router.post("/drafts", response_model=PluginDraftView, status_code=201)
def create_plugin_draft(
    payload: PluginDraftCreate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        return marketplace.draft_view(
            marketplace.create_or_update_draft(db, user_id, payload.manifest)
        )
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.get("/drafts/{plugin_id}", response_model=PluginDraftView)
def get_plugin_draft(
    plugin_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        plugin = marketplace.get_plugin(db, plugin_id, owner_id=user_id)
        return marketplace.draft_view(plugin)
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.put("/drafts/{plugin_id}", response_model=PluginDraftView)
def update_plugin_draft(
    plugin_id: UUID,
    payload: PluginDraftUpdate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        return marketplace.draft_view(
            marketplace.create_or_update_draft(db, user_id, payload.manifest, plugin_id)
        )
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.post("/drafts/{plugin_id}/publish", response_model=PluginDetail)
def publish_plugin_draft(
    plugin_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        plugin = marketplace.publish_draft(db, plugin_id, user_id)
        installations = db.query(marketplace.db_models.PluginInstallation).filter(
            marketplace.db_models.PluginInstallation.user_id == user_id,
            marketplace.db_models.PluginInstallation.plugin_id == plugin.id,
        ).all()
        installation = installations[0] if installations else None
        summary = marketplace._plugin_summary(plugin, user_id, installation)
        return PluginDetail(
            **summary.model_dump(),
            manifest=plugin.published_manifest_json or {},
            releases=release_views(plugin),
        )
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.delete("/drafts/{plugin_id}", status_code=204)
def delete_plugin_draft(
    plugin_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        marketplace.delete_draft(db, plugin_id, user_id)
        return Response(status_code=204)
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.get("/releases/{release_id}")
def get_plugin_release(
    release_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    """Read an immutable installed release for accurate configuration rendering."""
    from app.db.marketplace_models import CommunityPluginRelease

    release = db.query(CommunityPluginRelease).filter(
        CommunityPluginRelease.id == release_id
    ).first()
    if release is None:
        raise HTTPException(status_code=404, detail="Plugin release not found")
    if release.plugin.publisher_id != user_id:
        installed = db.query(marketplace.db_models.PluginInstallation).filter(
            marketplace.db_models.PluginInstallation.release_id == release.id,
            marketplace.db_models.PluginInstallation.user_id == user_id,
        ).first() is not None
        if not installed:
            raise HTTPException(status_code=404, detail="Plugin release not found")
    return {
        "id": str(release.id),
        "plugin_id": str(release.plugin_id),
        "version": release.version,
        "manifest_hash": release.manifest_hash,
        "publication_generation": release.publication_generation,
        "created_at": marketplace._iso(release.created_at),
        "manifest": release.manifest_json,
    }

@router.get("/{plugin_id}", response_model=PluginDetail)
def get_plugin(
    plugin_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        plugin = marketplace.get_plugin(db, plugin_id)
        if plugin.publisher_id != user_id and plugin.published_manifest_json is None:
            raise PluginNotFound("Plugin not found")
        manifest = plugin.published_manifest_json or plugin.draft_manifest_json
        installation = db.query(marketplace.db_models.PluginInstallation).filter(
            marketplace.db_models.PluginInstallation.user_id == user_id,
            marketplace.db_models.PluginInstallation.plugin_id == plugin.id,
        ).first()
        summary = marketplace._plugin_summary(plugin, user_id, installation)
        return PluginDetail(
            **summary.model_dump(), manifest=manifest, releases=release_views(plugin)
        )
    except PluginError as exc:
        raise _http_error(exc) from exc


def release_views(plugin) -> list[dict]:
    return [
        {
            "id": str(release.id),
            "version": release.version,
            "manifest_hash": release.manifest_hash,
            "publication_generation": release.publication_generation,
            "created_at": marketplace._iso(release.created_at),
        }
        for release in sorted(
            plugin.releases, key=lambda row: row.publication_generation, reverse=True
        )
    ]



@router.post("/{plugin_id}/install", response_model=PluginInstallationView, status_code=201)
def install_plugin(
    plugin_id: UUID,
    payload: PluginInstallRequest,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        installation = marketplace.install_plugin(
            db,
            user_id,
            plugin_id,
            release_id=_parse_release_id(payload.release_id),
            configuration=payload.configuration,
        )
        return marketplace.installation_view(db, installation)
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.patch("/installations/{installation_id}", response_model=PluginInstallationView)
def update_plugin_installation(
    installation_id: UUID,
    payload: PluginInstallationUpdate,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    if payload.enabled is None and payload.configuration is None:
        raise HTTPException(status_code=400, detail="Supply enabled or configuration")
    try:
        row = marketplace.update_installation(
            db,
            user_id,
            installation_id,
            enabled=payload.enabled,
            configuration=payload.configuration,
        )
        return marketplace.installation_view(db, row)
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.post("/installations/{installation_id}/upgrade", response_model=PluginInstallationView)
def upgrade_plugin_installation(
    installation_id: UUID,
    payload: PluginUpgradeRequest,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        row = marketplace.upgrade_installation(
            db, user_id, installation_id, release_id=_parse_release_id(payload.release_id)
        )
        return marketplace.installation_view(db, row)
    except PluginError as exc:
        raise _http_error(exc) from exc


@router.delete("/installations/{installation_id}", status_code=204)
def uninstall_plugin(
    installation_id: UUID,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    try:
        marketplace.uninstall_plugin(db, user_id, installation_id)
        return Response(status_code=204)
    except PluginError as exc:
        raise _http_error(exc) from exc
