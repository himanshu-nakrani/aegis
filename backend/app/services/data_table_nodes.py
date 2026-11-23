"""Compiler-facing durable table nodes.

These factories intentionally mirror the existing node-handler calling
convention. The compiler can import and dispatch them without adding storage or
expression logic to its own module.
"""

from __future__ import annotations

import json
from typing import Any, Callable
from uuid import UUID

from app.db.database import SessionLocal
from app.services.expressions import render_template
from app.services.data_table_service import (
    DataTableError,
    delete_row_by_key,
    get_row,
    row_out,
    table_for_workflow,
    upsert_row,
)

TABLE_NODE_TYPES = frozenset({"table_upsert", "table_lookup", "table_delete"})

TABLE_NODE_REGISTRY = [
    {
        "type": "table_upsert",
        "label": "Table Upsert",
        "category": "data",
        "description": "Create or update a keyed row in a durable workflow table",
        "executable": True,
        "supports_expressions": True,
    },
    {
        "type": "table_lookup",
        "label": "Table Lookup",
        "category": "data",
        "description": "Read a keyed row from a durable workflow table",
        "executable": True,
        "supports_expressions": True,
    },
    {
        "type": "table_delete",
        "label": "Table Delete",
        "category": "data",
        "description": "Delete a keyed row from a durable workflow table",
        "executable": True,
        "supports_expressions": True,
    },
]

TABLE_GRAPH_DEFAULTS: dict[str, dict[str, Any]] = {
    "table_upsert": {
        "tableId": "",
        "tableKey": "{{input.id}}",
        "tableFields": {"value": "{{last_output}}"},
        "tableMerge": False,
    },
    "table_lookup": {"tableId": "", "tableKey": "{{input.id}}"},
    "table_delete": {"tableId": "", "tableKey": "{{input.id}}"},
}

def table_node_config_error(data: dict[str, Any]) -> str | None:
    """Return the first deterministic authoring error for a table node."""
    node_type = data.get("nodeType")
    if node_type not in TABLE_NODE_TYPES:
        return None
    if not str(data.get("tableId") or data.get("tableName") or "").strip():
        return "Select a durable workflow table"
    if not str(data.get("tableKey") or "").strip():
        return "Enter a row key expression"
    if node_type == "table_upsert":
        fields = data.get("tableFields")
        if fields is not None and not isinstance(fields, dict):
            return "Table fields must be an object of field=expression entries"
        if isinstance(fields, dict) and any(
            not isinstance(field, str) or not field.strip() for field in fields
        ):
            return "Table field names must be non-empty strings"
    return None


def _execution_error(message: str) -> Exception:
    # Preserve the canonical node error class without importing the shared
    # node_handlers module into this separately integrated service.
    from app.services.node_handlers import NodeExecutionError

    return NodeExecutionError(message)


def _context(context_ref: dict[str, Any] | None, node_input: str) -> dict[str, Any]:
    return context_ref or {
        "input": {"text": node_input},
        "steps": {},
        "last_output": node_input,
        "memory": {},
    }


def _owner_context(context_ref: dict[str, Any] | None) -> tuple[Any, Any]:
    if not context_ref:
        raise _execution_error("Table node error: durable tables require a saved workflow run")
    try:
        workflow_id = context_ref["_workflow_id"]
        user_id = context_ref["_user_id"]
        if not workflow_id or not user_id:
            raise ValueError("missing owner context")
        return UUID(workflow_id) if isinstance(workflow_id, str) else workflow_id, UUID(user_id) if isinstance(user_id, str) else user_id
    except (KeyError, ValueError) as exc:
        raise _execution_error(
            "Table node error: durable tables require workflow and owner context"
        ) from exc


def _coerce_value(value: str) -> Any:
    stripped = value.strip()
    if not stripped:
        return ""
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        return value


def _render_fields(
    fields: Any,
    ctx: dict[str, Any],
    node_input: str,
) -> dict[str, Any]:
    if not isinstance(fields, dict):
        fields = {}
    rendered: dict[str, Any] = {}
    for field, expression in fields.items():
        if not isinstance(field, str) or not field.strip():
            raise _execution_error("Table upsert error: field names must be non-empty strings")
        template = expression if isinstance(expression, str) else json.dumps(expression, ensure_ascii=False)
        rendered[field] = _coerce_value(render_template(template, ctx, str(node_input)))
    return rendered


def _reference(table_reference: str | None, ctx: dict[str, Any], node_input: str) -> str:
    return render_template(table_reference or "", ctx, str(node_input)).strip()


def _key(key_expression: str | None, ctx: dict[str, Any], node_input: str) -> str:
    return render_template(key_expression or "{{input.id}}", ctx, str(node_input)).strip()


def _operation(
    *,
    table_reference: str | None,
    key_expression: str | None,
    fields: Any = None,
    merge: bool = False,
    operation: str,
    context_ref: dict[str, Any] | None,
    node_input: str,
) -> str:
    ctx = _context(context_ref, node_input)
    workflow_id, user_id = _owner_context(context_ref)
    reference = _reference(table_reference, ctx, node_input)
    key = _key(key_expression, ctx, node_input)
    db = SessionLocal()
    try:
        table = table_for_workflow(db, reference, workflow_id, user_id)
        result: dict[str, Any] = {
            "table_id": str(table.id),
            "table": table.name,
            "key": key,
            "found": False,
        }
        if operation == "upsert":
            data = _render_fields(fields, ctx, node_input)
            row, created = upsert_row(db, table, key=key, data=data, merge=merge)
            result.update({"stored": True, "created": created, "row": row_out(row), "data": row.data_json})
        elif operation == "lookup":
            row = get_row(db, table.id, key)
            result.update(
                {
                    "found": row is not None,
                    "row": row_out(row) if row is not None else None,
                    "data": row.data_json if row is not None else None,
                }
            )
        elif operation == "delete":
            deleted = delete_row_by_key(db, table, key=key)
            result.update({"deleted": deleted, "found": deleted})
        else:  # pragma: no cover - private factory guard
            raise ValueError(f"Unsupported table operation: {operation}")
        return json.dumps(result, ensure_ascii=False, default=str, allow_nan=False)
    except DataTableError as exc:
        db.rollback()
        raise _execution_error(f"Table {operation} error: {exc}") from exc
    except Exception as exc:
        db.rollback()
        if exc.__class__.__name__ == "NodeExecutionError":
            raise
        raise _execution_error(f"Table {operation} error: {exc}") from exc
    finally:
        db.close()


def make_table_upsert_fn(
    node_id: str,
    table_reference: str | None,
    key_expression: str | None,
    fields: Any,
    merge: bool,
    adk_name: str,
    context_ref: dict[str, Any] | None = None,
) -> Callable[[str], str]:
    def table_upsert(node_input: str) -> str:
        return _operation(
            table_reference=table_reference,
            key_expression=key_expression,
            fields=fields,
            merge=merge,
            operation="upsert",
            context_ref=context_ref,
            node_input=node_input,
        )

    table_upsert.__name__ = adk_name
    return table_upsert


def make_table_lookup_fn(
    node_id: str,
    table_reference: str | None,
    key_expression: str | None,
    adk_name: str,
    context_ref: dict[str, Any] | None = None,
) -> Callable[[str], str]:
    def table_lookup(node_input: str) -> str:
        return _operation(
            table_reference=table_reference,
            key_expression=key_expression,
            operation="lookup",
            context_ref=context_ref,
            node_input=node_input,
        )

    table_lookup.__name__ = adk_name
    return table_lookup


def make_table_delete_fn(
    node_id: str,
    table_reference: str | None,
    key_expression: str | None,
    adk_name: str,
    context_ref: dict[str, Any] | None = None,
) -> Callable[[str], str]:
    def table_delete(node_input: str) -> str:
        return _operation(
            table_reference=table_reference,
            key_expression=key_expression,
            operation="delete",
            context_ref=context_ref,
            node_input=node_input,
        )

    table_delete.__name__ = adk_name
    return table_delete


def build_table_node(node: dict, context_ref: dict[str, Any] | None = None) -> Callable[[str], str] | None:
    """Convenience dispatcher for the compiler; unknown types return ``None``."""
    data = node.get("data", {}) or {}
    node_type = data.get("nodeType")
    if node_type not in TABLE_NODE_TYPES:
        return None
    node_id = str(node["id"])
    safe_id = "".join(char if char.isalnum() or char == "_" else "_" for char in node_id)
    adk_name = f"{node_type}_{safe_id}"
    common = (
        node_id,
        data.get("tableId") or data.get("tableName"),
        data.get("tableKey", "{{input.id}}"),
    )
    if node_type == "table_upsert":
        return make_table_upsert_fn(
            *common,
            data.get("tableFields") or {},
            bool(data.get("tableMerge")),
            adk_name,
            context_ref,
        )
    factory = make_table_lookup_fn if node_type == "table_lookup" else make_table_delete_fn
    return factory(*common, adk_name, context_ref)
