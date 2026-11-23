"""Owner-scoped registry and compiler adapters for declarative community nodes.

Only validated, installed release manifests are consulted. Community types never
become runtime dispatch targets: they resolve to built-in executable adapters.
"""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, Any

from app.db.database import SessionLocal

if TYPE_CHECKING:
    from app.schemas.marketplace import PluginNodeView
    from app.services.node_registry import NodeTypeMeta


def register_node_definitions(
    user_id: Any,
) -> tuple[list[NodeTypeMeta], dict[str, PluginNodeView]]:
    """Return enabled definitions without mutating process-global node metadata."""
    from app.services.node_registry import NODE_REGISTRY, NODE_TYPES_BY_ID
    from app.services.plugin_marketplace import (
        PluginError,
        list_enabled_node_definitions,
    )

    registry = list(NODE_REGISTRY)
    views: dict[str, PluginNodeView] = {}
    if user_id in (None, ""):
        return registry, views
    db = SessionLocal()
    try:
        definitions = list_enabled_node_definitions(db, user_id)
        for definition in definitions:
            if definition.type.startswith("plugin:") and definition.adapter_type not in NODE_TYPES_BY_ID:
                raise PluginError(f"Unknown community adapter '{definition.adapter_type}'")
            views[definition.type] = definition
            meta: NodeTypeMeta = {
                "type": definition.type,
                "label": definition.label,
                "category": definition.category,
                "description": definition.description,
                "executable": definition.executable,
                "supports_expressions": definition.supports_expressions,
                "adapter_type": definition.adapter_type,
                "default_data": deepcopy(definition.default_data),
                "warning": definition.warning,
            }
            registry.append(meta)
        return registry, views
    finally:
        db.close()


def resolve_community_graph(graph_json: dict[str, Any], user_id: Any) -> dict[str, Any]:
    """Materialize enabled community adapters, preserving custom type provenance."""
    from app.services.plugin_marketplace import resolve_plugin_adapter

    plugin_nodes = [
        node
        for node in graph_json.get("nodes", [])
        if str((node.get("data") or {}).get("nodeType", "")).startswith("plugin:")
    ]
    if not plugin_nodes:
        return graph_json
    if user_id in (None, ""):
        raise ValueError("Community nodes require an authenticated workflow owner")
    resolved_views: dict[str, Any] = {}
    db = SessionLocal()
    try:
        for node in plugin_nodes:
            node_type = node["data"]["nodeType"]
            if node_type not in resolved_views:
                resolved_views[node_type] = resolve_plugin_adapter(db, node_type, user_id)
        # Graph validation happens before adapter dispatch, so apply the same
        # structural rules to the concrete built-in adapter configurations.
        from app.services.graph_validation import validate_workflow_graph

        transformed = deepcopy(graph_json)
        for node in transformed.get("nodes", []):
            data = node.get("data") or {}
            node_type = data.get("nodeType")
            if node_type not in resolved_views:
                continue
            adapter = resolved_views[node_type]
            adapter_type = adapter["adapter_type"]
            # The resolver supplies immutable release configuration. Preserve
            # author identity and provenance, while never accepting dispatch or
            # adapter fields from the stored graph itself.
            authored = {key: value for key, value in data.items() if key in {"label", "retries", "retryDelaySec", "timeoutSec"}}
            validated_config = deepcopy(adapter["data"])
            validated_config.update(authored)
            validated_config["nodeType"] = adapter_type
            validated_config["pluginType"] = node_type
            node["data"] = validated_config
        validate_workflow_graph(transformed)
        return transformed
    finally:
        db.close()
