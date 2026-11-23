"""Validation, publication, installation and runtime resolution for plugins.

Community packages are data, not downloadable software. Every enabled node is
resolved from an immutable installed release into the same adapters used by
built-in workflow nodes. No manifest value is imported, evaluated, or executed
as source code.
"""

from __future__ import annotations

import hashlib
import json
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

import sqlalchemy as sa
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db import marketplace_models as db_models
from app.schemas.marketplace import (
    PluginConfigurationField,
    PluginInstallationView,
    PluginManifest,
    PluginNodeView,
    PluginSummary,
)
from app.services.node_registry import NODE_TYPES_BY_ID


SAFETY_WARNING = (
    "Community packages are declarative and unverified. Review their runtime "
    "adapters and outbound destinations before enabling them. Requests are "
    "subject to the same SSRF protections as built-in HTTP tools."
)


class PluginError(ValueError):
    """A safe client-facing plugin error, without exception-specific internals."""


class PluginNotFound(PluginError):
    pass




class PluginConflict(PluginError):
    pass


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def manifest_hash(manifest: dict[str, Any]) -> str:
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def validate_manifest(raw: dict[str, Any]) -> PluginManifest:
    try:
        parsed = PluginManifest.model_validate(raw)
    except ValidationError as exc:
        messages: list[str] = []
        for error in exc.errors()[:12]:
            location = ".".join(str(part) for part in error.get("loc", ()) if part != "__root__")
            message = str(error.get("msg", "Invalid value")).removeprefix("Value error, ")
            messages.append(f"{location}: {message}" if location else message)
        raise PluginError("Invalid plugin manifest: " + "; ".join(messages)) from exc
    return parsed


def get_plugin(
    db: Session,
    plugin_id: UUID,
    *,
    owner_id: UUID | None = None,
    published_only: bool = False,
) -> db_models.CommunityPlugin:
    query = db.query(db_models.CommunityPlugin).filter(db_models.CommunityPlugin.id == plugin_id)
    if owner_id is not None:
        query = query.filter(db_models.CommunityPlugin.publisher_id == owner_id)
    if published_only:
        query = query.filter(db_models.CommunityPlugin.published_manifest_json.is_not(None))
    plugin = query.first()
    if plugin is None:
        raise PluginNotFound("Plugin not found")
    return plugin


def get_release(
    db: Session,
    plugin: db_models.CommunityPlugin,
    release_id: UUID | None = None,
) -> db_models.CommunityPluginRelease:
    query = db.query(db_models.CommunityPluginRelease).filter(
        db_models.CommunityPluginRelease.plugin_id == plugin.id
    )
    if release_id is None:
        release = query.order_by(
            db_models.CommunityPluginRelease.publication_generation.desc()
        ).first()
    else:
        release = query.filter(db_models.CommunityPluginRelease.id == release_id).first()
    if release is None:
        raise PluginNotFound("Published plugin release not found")
    return release


def _validated_release(release: db_models.CommunityPluginRelease) -> PluginManifest:
    manifest = validate_manifest(release.manifest_json)
    normalized = manifest.model_dump(mode="json")
    if release.manifest_hash != manifest_hash(normalized):
        raise PluginConflict("Release content hash does not match its immutable manifest")
    return manifest

def create_or_update_draft(
    db: Session,
    user_id: UUID,
    raw_manifest: dict[str, Any],
    plugin_id: UUID | None = None,
) -> db_models.CommunityPlugin:
    manifest = validate_manifest(raw_manifest)
    normalized = manifest.model_dump(mode="json")
    now = datetime.now(timezone.utc)
    if plugin_id is not None:
        plugin = get_plugin(db, plugin_id, owner_id=user_id)
        plugin.name = manifest.name
        plugin.slug = manifest.slug
        plugin.description = manifest.description
        plugin.publisher = manifest.publisher.name
        plugin.category = manifest.category
        plugin.version = manifest.version
        plugin.draft_manifest_json = normalized
        plugin.updated_at = now
        # A published package remains installable while its next draft is edited.
        if plugin.published_manifest_json is not None:
            plugin.status = "published"
    else:
        plugin = db_models.CommunityPlugin(
            publisher_id=user_id,
            slug=manifest.slug,
            name=manifest.name,
            description=manifest.description,
            publisher=manifest.publisher.name,
            category=manifest.category,
            version=manifest.version,
            draft_manifest_json=normalized,
            status="draft",
        )
        db.add(plugin)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise PluginConflict(f"A plugin with slug '{manifest.slug}' already exists") from exc
    db.refresh(plugin)
    return plugin


def publish_draft(db: Session, plugin_id: UUID, user_id: UUID) -> db_models.CommunityPlugin:
    plugin = get_plugin(db, plugin_id, owner_id=user_id)
    manifest = validate_manifest(plugin.draft_manifest_json)
    normalized = manifest.model_dump(mode="json")
    content_hash = manifest_hash(normalized)
    existing = (
        db.query(db_models.CommunityPluginRelease)
        .filter(
            db_models.CommunityPluginRelease.plugin_id == plugin.id,
            db_models.CommunityPluginRelease.version == manifest.version,
        )
        .first()
    )
    if existing is not None:
        if existing.manifest_hash != content_hash:
            raise PluginConflict(
                f"Version {manifest.version} was already published with different content; "
                "increment the semantic version"
            )
        # Idempotent publication: preserve the accepted immutable release and
        # installations, while making the already identical release current.
        release = existing
    else:
        generation = (plugin.publication_generation or 0) + 1
        plugin.publication_generation = generation
        release = db_models.CommunityPluginRelease(
            plugin_id=plugin.id,
            publisher_id=user_id,
            version=manifest.version,
            manifest_json=normalized,
            manifest_hash=content_hash,
            publication_generation=generation,
        )
        db.add(release)
    plugin.published_manifest_json = normalized
    plugin.published_manifest_hash = content_hash
    plugin.published_at = datetime.now(timezone.utc)
    plugin.status = "published"
    db.commit()
    db.refresh(plugin)
    return plugin


def delete_draft(db: Session, plugin_id: UUID, user_id: UUID) -> None:
    plugin = get_plugin(db, plugin_id, owner_id=user_id)
    if plugin.installations:
        raise PluginConflict("Uninstall this package for all users before deleting it")
    db.delete(plugin)
    db.commit()


def _configuration_defaults(manifest: PluginManifest) -> dict[str, Any]:
    return {
        field.key: field.default
        for field in manifest.configuration
        if field.default is not None
    }


def validate_configuration(
    manifest: PluginManifest | dict[str, Any],
    supplied: dict[str, Any] | None,
) -> dict[str, Any]:
    parsed = manifest if isinstance(manifest, PluginManifest) else validate_manifest(manifest)
    values = _configuration_defaults(parsed)
    supplied = supplied or {}
    if not isinstance(supplied, dict):
        raise PluginError("Plugin configuration must be an object")
    fields = {field.key: field for field in parsed.configuration}
    unknown = set(supplied) - set(fields)
    if unknown:
        raise PluginError(f"Unknown plugin configuration keys: {', '.join(sorted(unknown))}")
    values.update(supplied)
    for key, field in fields.items():
        value = values.get(key)
        if field.required and (value is None or (isinstance(value, str) and not value.strip())):
            raise PluginError(f"Required plugin configuration '{key}' is missing")
        if value is None:
            continue
        _validate_configuration_value(field, value)
    return values


def _validate_configuration_value(field: PluginConfigurationField, value: Any) -> None:
    expected = {"string": str, "url": str, "number": (int, float), "boolean": bool}[field.type]
    if isinstance(value, bool) and field.type != "boolean":
        raise PluginError(f"Configuration '{field.key}' must be {field.type}")
    if not isinstance(value, expected):
        raise PluginError(f"Configuration '{field.key}' must be {field.type}")
    if isinstance(value, str) and len(value) > 4096:
        raise PluginError(f"Configuration '{field.key}' exceeds 4096 characters")
    if field.type == "url":
        from app.schemas.marketplace import validate_action_url

        try:
            validate_action_url(value)
        except ValueError as exc:
            raise PluginError(f"Configuration '{field.key}' is not a safe URL: {exc}") from exc


def install_plugin(
    db: Session,
    user_id: UUID,
    plugin_id: UUID,
    *,
    release_id: UUID | None = None,
    configuration: dict[str, Any] | None = None,
) -> db_models.PluginInstallation:
    plugin = get_plugin(db, plugin_id, published_only=True)
    release = get_release(db, plugin, release_id)
    manifest = validate_manifest(release.manifest_json)
    if release.manifest_hash != manifest_hash(manifest.model_dump(mode="json")):
        raise PluginConflict("Release content hash does not match its immutable manifest")
    if db.query(db_models.PluginInstallation).filter(
        db_models.PluginInstallation.user_id == user_id,
        db_models.PluginInstallation.plugin_id == plugin.id,
    ).first() is not None:
        raise PluginConflict("Plugin is already installed; upgrade the existing installation instead")
    values = validate_configuration(manifest, configuration)
    row = db_models.PluginInstallation(
        user_id=user_id,
        plugin_id=plugin.id,
        release_id=release.id,
        installed_version=release.version,
        installed_manifest_hash=release.manifest_hash,
        enabled=True,
        configuration_json=values,
    )
    db.add(row)
    # Atomic across SQLite and Postgres; don't increment when uniqueness fails.
    db.query(db_models.CommunityPlugin).filter(db_models.CommunityPlugin.id == plugin.id).update(
        {db_models.CommunityPlugin.install_count: sa.func.coalesce(db_models.CommunityPlugin.install_count, 0) + 1}
    )
    db.commit()
    db.refresh(row)
    return row


def get_installation(
    db: Session,
    user_id: UUID,
    installation_id: UUID,
) -> db_models.PluginInstallation:
    row = db.query(db_models.PluginInstallation).filter(
        db_models.PluginInstallation.id == installation_id,
        db_models.PluginInstallation.user_id == user_id,
    ).first()
    if row is None:
        raise PluginNotFound("Plugin installation not found")
    return row


def update_installation(
    db: Session,
    user_id: UUID,
    installation_id: UUID,
    *,
    enabled: bool | None = None,
    configuration: dict[str, Any] | None = None,
) -> db_models.PluginInstallation:
    row = get_installation(db, user_id, installation_id)
    if configuration is not None:
        row.configuration_json = validate_configuration(row.release.manifest_json, configuration)
    if enabled is not None:
        if enabled:
            # Do not enable corrupt/unparseable persisted data.
            _check_release_integrity(row)
        row.enabled = enabled
    db.commit()
    db.refresh(row)
    return row


def _check_release_integrity(row: db_models.PluginInstallation) -> None:
    manifest = _validated_release(row.release)
    if row.installed_manifest_hash != manifest_hash(manifest.model_dump(mode="json")):
        raise PluginConflict("Installed release hash does not match its manifest")

def upgrade_installation(
    db: Session,
    user_id: UUID,
    installation_id: UUID,
    *,
    release_id: UUID | None = None,
) -> db_models.PluginInstallation:
    row = get_installation(db, user_id, installation_id)
    release = get_release(db, row.plugin, release_id)
    _validated_release(release)
    # Existing local values are overlaid on any newly introduced defaults.
    configuration = validate_configuration(release.manifest_json, row.configuration_json)
    row.release_id = release.id
    row.release = release
    row.installed_version = release.version
    row.installed_manifest_hash = release.manifest_hash
    row.configuration_json = configuration
    db.commit()
    db.refresh(row)
    return row


def uninstall_plugin(db: Session, user_id: UUID, installation_id: UUID) -> None:
    row = get_installation(db, user_id, installation_id)
    db.delete(row)
    db.flush()
    db.query(db_models.CommunityPlugin).filter(
        db_models.CommunityPlugin.id == row.plugin_id,
        db_models.CommunityPlugin.install_count > 0,
    ).update(
        {db_models.CommunityPlugin.install_count: db_models.CommunityPlugin.install_count - 1}
    )
    db.commit()


def list_published_plugins(
    db: Session,
    user_id: UUID,
    *,
    search: str | None = None,
    category: str | None = None,
    limit: int = 100,
) -> list[PluginSummary]:
    query = db.query(db_models.CommunityPlugin).filter(
        db_models.CommunityPlugin.published_manifest_json.is_not(None)
    )
    if category:
        query = query.filter(db_models.CommunityPlugin.category == category)
    rows = query.order_by(
        db_models.CommunityPlugin.install_count.desc(),
        db_models.CommunityPlugin.published_at.desc(),
    ).limit(min(max(limit, 1), 200)).all()
    installations = db.query(db_models.PluginInstallation).filter(
        db_models.PluginInstallation.user_id == user_id
    ).all()
    by_plugin = {row.plugin_id: row for row in installations}
    summaries: list[PluginSummary] = []
    needle = (search or "").strip().lower()
    for plugin in rows:
        manifest = plugin.published_manifest_json or {}
        haystack = " ".join(
            str(value).lower()
            for value in (
                plugin.name,
                plugin.description,
                plugin.slug,
                plugin.publisher,
                plugin.category,
                " ".join(manifest.get("categories", [])),
                " ".join(node.get("display_name", "") for node in manifest.get("nodes", [])),
            )
        )
        if needle and needle not in haystack:
            continue
        summaries.append(_plugin_summary(plugin, user_id, by_plugin.get(plugin.id)))
    return summaries


def _plugin_summary(
    plugin: db_models.CommunityPlugin,
    user_id: UUID,
    installation: db_models.PluginInstallation | None = None,
) -> PluginSummary:
    manifest = plugin.published_manifest_json or {}
    latest = max(plugin.releases, key=lambda row: row.publication_generation, default=None)
    return PluginSummary(
        id=str(plugin.id),
        slug=plugin.slug,
        name=plugin.name,
        description=plugin.description,
        version=manifest.get("version") or plugin.version,
        publisher=manifest.get("publisher") or {"name": plugin.publisher, "verified": False},
        category=plugin.category,
        categories=manifest.get("categories", []),
        license=manifest.get("license", "MIT"),
        homepage=manifest.get("homepage"),
        node_count=len(manifest.get("nodes", [])),
        install_count=plugin.install_count or 0,
        status=plugin.status,
        manifest_hash=plugin.published_manifest_hash,
        published_at=_iso(plugin.published_at),
        owned_by_current_user=plugin.publisher_id == user_id,
        installed_release_id=str(installation.release_id) if installation else None,
        installed_version=installation.installed_version if installation else None,
        latest_release_id=str(latest.id) if latest else None,
        warning=SAFETY_WARNING,
    )


def _node_view(
    manifest: PluginManifest,
    node_index: int,
    installation: db_models.PluginInstallation | None = None,
) -> PluginNodeView:
    node = manifest.nodes[node_index]
    configuration = installation.configuration_json if installation else _configuration_defaults(manifest)
    data = materialize_node_data(
        manifest,
        node.key,
        configuration,
        plugin_id=str(installation.plugin_id) if installation else None,
        plugin_version=manifest.version,
    )
    return PluginNodeView(
        type=f"{manifest.qualified_prefix}{node.key}",
        key=node.key,
        label=node.display_name,
        description=node.description,
        category=node.category,
        icon=node.icon,
        adapter_type=node.adapter_type or "tool",
        default_data=data,
        supports_expressions=bool(
            NODE_TYPES_BY_ID.get(node.adapter_type or "tool", {}).get("supports_expressions", False)
        ),
        warning=SAFETY_WARNING,
    )


def installation_view(
    db: Session,
    row: db_models.PluginInstallation,
) -> PluginInstallationView:
    manifest = validate_manifest(row.release.manifest_json)
    if row.installed_manifest_hash != manifest_hash(manifest.model_dump(mode="json")):
        raise PluginConflict("Installed release hash does not match its manifest")
    latest = get_release(db, row.plugin)
    return PluginInstallationView(
        id=str(row.id),
        plugin_id=str(row.plugin_id),
        release_id=str(row.release_id),
        slug=row.plugin.slug,
        name=row.plugin.name,
        version=row.installed_version,
        enabled=row.enabled,
        configuration=row.configuration_json or {},
        provenance={
            "publisher": manifest.publisher.model_dump(mode="json"),
            "publisher_id": str(row.release.publisher_id),
            "release_id": str(row.release.id),
            "manifest_hash": row.installed_manifest_hash,
            "publication_generation": row.release.publication_generation,
            "license": manifest.license,
            "verified": False,
        },
        latest_release_id=str(latest.id),
        update_available=latest.manifest_hash != row.installed_manifest_hash,
        nodes=[_node_view(manifest, index, row) for index in range(len(manifest.nodes))],
        installed_at=_iso(row.installed_at),
        updated_at=_iso(row.updated_at),
        warning=SAFETY_WARNING,
    )


def _substitute_graphql_variables(value: Any, configuration: dict[str, Any]) -> Any:
    """Recursively type configuration markers inside a GraphQL JSON object."""
    from app.services.expressions import _EXPRESSION_PATTERN

    if isinstance(value, dict):
        return {key: _substitute_graphql_variables(item, configuration) for key, item in value.items()}
    if isinstance(value, list):
        return [_substitute_graphql_variables(item, configuration) for item in value]
    if not isinstance(value, str):
        return value
    whole = _EXPRESSION_PATTERN.fullmatch(value)
    if whole and whole.group(1).strip().startswith("plugin.config."):
        return configuration.get(whole.group(1).strip().removeprefix("plugin.config."))
    return _substitute_configuration(value, configuration)
def _substitute_configuration(value: Any, configuration: dict[str, Any]) -> Any:
    """Replace only the package's declared non-secret configuration namespace."""
    from app.services.expressions import _EXPRESSION_PATTERN

    if isinstance(value, dict):
        return {key: _substitute_configuration(item, configuration) for key, item in value.items()}
    if isinstance(value, list):
        return [_substitute_configuration(item, configuration) for item in value]
    if not isinstance(value, str):
        return value

    def replace(match):
        path = match.group(1).strip()
        if not path.startswith("plugin.config."):
            return match.group(0)
        key = path.removeprefix("plugin.config.")
        replacement = configuration.get(key)
        if replacement is None:
            return ""
        return str(replacement).lower() if isinstance(replacement, bool) else str(replacement)

    return _EXPRESSION_PATTERN.sub(replace, value)

def materialize_node_data(
    manifest: PluginManifest,
    node_key: str,
    configuration: dict[str, Any],
    *,
    plugin_id: str | None,
    plugin_version: str,
) -> dict[str, Any]:
    """Translate one declaration to data consumed by the existing compiler."""
    node = next((entry for entry in manifest.nodes if entry.key == node_key), None)
    if node is None:
        raise PluginError(f"Plugin '{manifest.slug}' does not define node '{node_key}'")
    data = _substitute_configuration(deepcopy(node.config_template), configuration)
    if node.action is not None:
        action = node.action
        if action.kind == "graphql":
            parsed_variables = json.loads(action.variables) if action.variables is not None else None
            runtime_variables = json.dumps(
                _substitute_graphql_variables(parsed_variables, configuration),
                separators=(",", ":"),
            )
            body_template = '{"query":' + json.dumps(action.query)
            body_template += ',"variables":' + runtime_variables
            if action.operation_name is not None:
                body_template += ',"operationName":' + json.dumps(action.operation_name)
            body_template += "}"
            action_data = {
                "toolType": "http",
                "httpMethod": "POST",
                "httpUrl": _substitute_configuration(action.url, configuration),
                "httpHeaders": {
                    "Content-Type": "application/json",
                    **_substitute_configuration(action.headers, configuration),
                },
                "httpBody": body_template,
            }
        else:
            action_data = {
                "toolType": "http",
                "httpMethod": action.method,
                "httpUrl": _substitute_configuration(action.url, configuration),
                "httpHeaders": _substitute_configuration(dict(action.headers), configuration),
                "httpBody": _substitute_configuration(action.body, configuration),
            }
        data.update(action_data)
    # Manifest metadata is decorative/provenance only. Runtime execution takes
    # adapter_type and declarative data above, never custom nodeType dispatch.
    data.update({
        "label": node.display_name,
        "pluginType": f"{manifest.qualified_prefix}{node.key}",
        "pluginId": plugin_id,
        "pluginSlug": manifest.slug,
        "pluginVersion": plugin_version,
        "pluginConfig": dict(configuration),
    })
    if node.adapter_type != "tool":
        data.pop("toolType", None)
    return data


def resolve_plugin_graph(
    db: Session,
    graph_json: dict[str, Any],
    user_id: UUID,
) -> dict[str, Any]:
    """Return a graph in which enabled custom nodes use built-in node types.

    Parent integration calls this before graph validation and compilation. The
    package-qualified type remains in ``pluginType`` for provenance/UI, while
    ``nodeType`` and config are built-in adapter fields only.
    """
    plugin_nodes: dict[str, list[dict[str, Any]]] = {}
    for node in graph_json.get("nodes", []):
        data = node.get("data") or {}
        node_type = data.get("pluginType") or data.get("nodeType")
        if isinstance(node_type, str) and node_type.startswith("plugin:"):
            if node_type.count(":") != 2 or not all(node_type.split(":")):
                raise PluginError(f"Invalid community node type '{node_type}'")
            plugin_nodes.setdefault(node_type.split(":", 2)[1], []).append(node)
    if not plugin_nodes:
        return deepcopy(graph_json)
    slugs = set(plugin_nodes)
    installations = db.query(db_models.PluginInstallation).filter(
        db_models.PluginInstallation.user_id == user_id,
        db_models.PluginInstallation.enabled.is_(True),
    ).all()
    by_slug = {row.plugin.slug: row for row in installations}
    if slugs - set(by_slug):
        missing = ", ".join(sorted(slugs - set(by_slug)))
        raise PluginError(f"Required community plugin is not installed and enabled: {missing}")
    transformed = deepcopy(graph_json)
    for node in transformed.get("nodes", []):
        data = node.get("data") or {}
        qualified = data.get("pluginType") or data.get("nodeType")
        if not isinstance(qualified, str) or not qualified.startswith("plugin:"):
            continue
        parts = qualified.split(":")
        if len(parts) != 3 or not all(parts):
            raise PluginError(f"Invalid community node type '{qualified}'")
        _, slug, key = parts
        row = by_slug[slug]
        raw_manifest = row.release.manifest_json
        if row.installed_manifest_hash != manifest_hash(raw_manifest):
            raise PluginError(f"Installed plugin '{slug}' failed its manifest integrity check")
        manifest = validate_manifest(raw_manifest)
        data.update(materialize_node_data(
            manifest,
            key,
            row.configuration_json or {},
            plugin_id=str(row.plugin_id),
            plugin_version=row.installed_version,
        ))
        data["nodeType"] = next(
            entry.adapter_type for entry in manifest.nodes if entry.key == key
        )
    return transformed


def list_enabled_node_definitions(
    db: Session,
    user_id: UUID,
) -> list[PluginNodeView]:
    """Registry hook: metadata/default data for every enabled installed node."""
    rows = db.query(db_models.PluginInstallation).filter(
        db_models.PluginInstallation.user_id == user_id,
        db_models.PluginInstallation.enabled.is_(True),
    ).all()
    definitions: list[PluginNodeView] = []
    for row in rows:
        manifest = validate_manifest(row.release.manifest_json)
        if row.installed_manifest_hash != manifest_hash(manifest.model_dump(mode="json")):
            raise PluginError(f"Installed plugin '{row.plugin.slug}' failed its manifest integrity check")
        definitions.extend(_node_view(manifest, index, row) for index in range(len(manifest.nodes)))
    return definitions


def resolve_plugin_adapter(
    db: Session,
    node_type: str,
    user_id: UUID,
) -> dict[str, Any] | None:
    """Compiler hook: resolve a single custom type to built-in adapter data.

    The returned mapping never contains ``nodeType``; callers must use the
    ``adapter_type`` member to dispatch through their existing node factory.
    """
    if not node_type.startswith("plugin:"):
        return None
    parts = node_type.split(":")
    if len(parts) != 3 or not all(parts):
        raise PluginError(f"Invalid community node type '{node_type}'")
    _, slug, key = parts
    row = db.query(db_models.PluginInstallation).join(db_models.CommunityPlugin).filter(
        db_models.PluginInstallation.user_id == user_id,
        db_models.PluginInstallation.enabled.is_(True),
        db_models.CommunityPlugin.slug == slug,
    ).first()
    if row is None:
        raise PluginError(f"Community plugin '{slug}' is not installed and enabled")
    manifest = validate_manifest(row.release.manifest_json)
    if row.installed_manifest_hash != manifest_hash(manifest.model_dump(mode="json")):
        raise PluginError(f"Installed plugin '{slug}' failed its manifest integrity check")
    definition = next((entry for entry in manifest.nodes if entry.key == key), None)
    if definition is None:
        raise PluginError(f"Plugin '{slug}' does not define node '{key}'")
    data = materialize_node_data(
        manifest,
        key,
        row.configuration_json or {},
        plugin_id=str(row.plugin_id),
        plugin_version=row.installed_version,
    )
    return {"adapter_type": definition.adapter_type, "data": data}


def draft_view(plugin: db_models.CommunityPlugin) -> dict[str, Any]:
    return {
        "id": str(plugin.id),
        "manifest": plugin.draft_manifest_json,
        "status": plugin.status,
        "published_version": (plugin.published_manifest_json or {}).get("version"),
        "publication_generation": plugin.publication_generation,
        "created_at": _iso(plugin.created_at),
        "updated_at": _iso(plugin.updated_at),
    }
