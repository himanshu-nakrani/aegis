"""First-class HTTP connectors backed by owner-scoped bearer credentials.

The integration node owns credential lookup; callers pass an already resolved
credential config to these functions. No connector-wide or process-wide secrets
are stored here.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Callable

from app.http_client import get_http_client
from app.services.expressions import render_template
from app.services.url_safety import safe_http_request

MAX_CONNECTOR_RESPONSE_BYTES = 50_000
MAX_GRAPHQL_QUERY_CHARS = 50_000
MAX_GRAPHQL_VARIABLES_CHARS = 50_000
MAX_NOTION_QUERY_CHARS = 500
NOTION_ENDPOINT = "https://api.notion.com/v1"
NOTION_VERSION = "2022-06-28"

GRAPHQL_CONNECTOR_CONFIG_SCHEMA: dict[str, Any] = {
    "integrationType": {"const": "graphql"},
    "credentialId": {"type": "string", "format": "uuid"},
    "credentialName": {"type": "string"},
    "graphqlUrl": {"type": "string", "format": "uri", "description": "HTTP(S) GraphQL endpoint; private/local targets are rejected"},
    "graphqlQuery": {"type": "string", "minLength": 1, "maxLength": MAX_GRAPHQL_QUERY_CHARS},
    "graphqlVariables": {"type": "string", "description": "JSON object of GraphQL variables"},
}

NOTION_CONNECTOR_CONFIG_SCHEMA: dict[str, Any] = {
    "integrationType": {"const": "notion"},
    "credentialId": {"type": "string", "format": "uuid"},
    "credentialName": {"type": "string"},
    "notionOperation": {"type": "string", "enum": ["search", "read_page", "read_block"], "default": "search"},
    "notionQuery": {"type": "string", "maxLength": MAX_NOTION_QUERY_CHARS},
    "notionPageId": {"type": "string", "description": "Page UUID for read_page"},
    "notionBlockId": {"type": "string", "description": "Block UUID for read_block"},
    "notionPageSize": {"type": "integer", "minimum": 1, "maximum": 100, "default": 25},
}


def _node_error(message: str) -> Exception:
    from app.services.node_handlers import NodeExecutionError

    return NodeExecutionError(message)


def _bearer_token(config: dict[str, Any], label: str) -> str:
    token = config.get("access_token") or config.get("token") or config.get("bearer_token")
    if not isinstance(token, str) or not token.strip():
        raise _node_error(f"{label} error: credential missing access_token")
    token = token.strip()
    if any(character in token for character in "\r\n\x00"):
        raise _node_error(f"{label} error: credential access_token contains invalid characters")
    return token


def _render_json_object(raw: str | None, context: dict[str, Any], node_input: str) -> dict[str, Any]:
    if raw is None or not raw.strip():
        return {}
    try:
        value = json.loads(render_template(raw, context, node_input))
    except (json.JSONDecodeError, TypeError) as exc:
        raise _node_error(f"GraphQL error: variables must be a valid JSON object: {exc}") from exc
    if not isinstance(value, dict):
        raise _node_error("GraphQL error: variables must be a JSON object")
    return value


def _response_payload(response: Any, label: str) -> dict[str, Any]:
    """Return a bounded JSON body, retaining transport status downstream."""
    if not response.is_success:
        try:
            body = response.json()
            detail = body.get("errors") or body.get("message") or body
        except (ValueError, AttributeError):
            detail = response.text[:500]
        raise _node_error(f"{label} error: HTTP {response.status_code}: {detail}")
    try:
        body = response.json()
    except ValueError as exc:
        snippet = response.text[:500]
        raise _node_error(
            f"{label} error: HTTP {response.status_code} returned non-JSON data: {snippet}"
        ) from exc
    if label == "GraphQL":
        if not isinstance(body, dict):
            raise _node_error("GraphQL error: response JSON must be an object")
        # A 200 response carrying GraphQL errors is still a failed operation.
        if isinstance(body.get("errors"), list) and body["errors"]:
            raise _node_error(f"GraphQL error: {body['errors']}")
    return {"status": response.status_code, "data": body}


async def run_graphql_connector(
    config: dict[str, Any],
    url_template: str,
    query_template: str,
    variables_template: str | None,
    context: dict[str, Any],
    node_input: str,
) -> str:
    token = _bearer_token(config, "GraphQL")
    url = render_template(url_template or "", context, node_input).strip()
    query = render_template(query_template or "", context, node_input)
    if not url:
        raise _node_error("GraphQL error: endpoint URL is required")
    if not query.strip():
        raise _node_error("GraphQL error: query is required")
    if len(query) > MAX_GRAPHQL_QUERY_CHARS:
        raise _node_error(f"GraphQL error: query exceeds {MAX_GRAPHQL_QUERY_CHARS} characters")
    if variables_template and len(variables_template) > MAX_GRAPHQL_VARIABLES_CHARS:
        raise _node_error(f"GraphQL error: variables exceed {MAX_GRAPHQL_VARIABLES_CHARS} characters")
    variables = _render_json_object(variables_template, context, node_input)

    try:
        # Public-target DNS validation/pinning, redirect revalidation and
        # cross-origin Authorization stripping all come from safe_http_request.
        response = await safe_http_request(
            get_http_client(),
            "POST",
            url,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            content=json.dumps(
                {"query": query, "variables": variables}, ensure_ascii=False
            ).encode("utf-8"),
            max_body_bytes=MAX_CONNECTOR_RESPONSE_BYTES,
        )
        return json.dumps(_response_payload(response, "GraphQL"), ensure_ascii=False, default=str)
    except Exception as exc:
        from app.services.node_handlers import NodeExecutionError

        if isinstance(exc, NodeExecutionError):
            raise
        raise _node_error(f"GraphQL error: {exc}") from exc


def _notion_target(template: str, description: str) -> str:
    target = template.strip()
    if not target:
        raise _node_error(f"Notion error: {description} is required")
    if "/" in target or "?" in target or "#" in target or any(character.isspace() for character in target):
        raise _node_error(f"Notion error: {description} must be a single ID, not a URL or path")
    # Accept hyphenated and compact UUIDs but never endpoint/path overrides.
    compact = target.replace("-", "")
    if len(compact) != 32 or any(character not in "0123456789abcdefABCDEF" for character in compact):
        raise _node_error(f"Notion error: {description} must be a UUID")
    return target


async def _notion_request(
    method: str,
    path: str,
    token: str,
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    response = await safe_http_request(
        get_http_client(),
        method,
        f"{NOTION_ENDPOINT}{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        content=json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None,
        max_body_bytes=MAX_CONNECTOR_RESPONSE_BYTES,
        # Notion owns this fixed target; do not replay a workspace token on redirects.
        max_redirects=0,
    )
    return _response_payload(response, "Notion")


async def run_notion_connector(
    config: dict[str, Any],
    operation: str,
    query_template: str,
    page_id_template: str,
    block_id_template: str,
    page_size: int,
    context: dict[str, Any],
    node_input: str,
) -> str:
    token = _bearer_token(config, "Notion")
    operation = (operation or "search").lower()
    try:
        if operation == "search":
            query = render_template(query_template or "", context, node_input)
            if len(query) > MAX_NOTION_QUERY_CHARS:
                raise _node_error(f"Notion error: search query exceeds {MAX_NOTION_QUERY_CHARS} characters")
            page_size = max(1, min(100, int(page_size or 25)))
            result = await _notion_request(
                "POST", "/search", token, {"query": query, "page_size": page_size}
            )
        elif operation == "read_page":
            page_id = _notion_target(
                render_template(page_id_template or "", context, node_input), "page ID"
            )
            result = await _notion_request("GET", f"/pages/{page_id}", token)
        elif operation == "read_block":
            block_id = _notion_target(
                render_template(block_id_template or "", context, node_input), "block ID"
            )
            metadata = await _notion_request("GET", f"/blocks/{block_id}", token)
            children = await _notion_request(
                "GET", f"/blocks/{block_id}/children?page_size=100", token
            )
            result = {
                "status": children["status"],
                "data": {"block": metadata["data"], "children": children["data"]},
            }
        else:
            raise _node_error(f"Notion error: unsupported operation '{operation}'")
        return json.dumps(result, ensure_ascii=False, default=str)
    except Exception as exc:
        from app.services.node_handlers import NodeExecutionError

        if isinstance(exc, NodeExecutionError):
            raise
        raise _node_error(f"Notion error: {exc}") from exc


def make_graphql_integration(
    *,
    credential_id: str | None,
    credential_name: str | None,
    url: str,
    query: str,
    variables: str | None,
    adk_name: str,
    context_ref: dict[str, Any] | None,
    credential_loader: Callable[..., dict[str, Any]],
) -> Callable[[str], Any]:
    """Build a callable while injecting the integration's owner-scoped loader.

    ``credential_loader`` accepts ``(user_id, credential_id, credential_name)``.
    """

    async def graphql(node_input: str) -> str:
        ctx = context_ref or {"input": {"text": node_input}, "steps": {}, "last_output": node_input, "memory": {}}
        config = await asyncio.to_thread(
            credential_loader,
            str(context_ref.get("_user_id")) if context_ref else None,
            credential_id,
            credential_name,
        )
        if not config:
            raise _node_error("Integration error: credential not found for graphql")
        return await run_graphql_connector(config, url, query, variables, ctx, node_input)

    graphql.__name__ = adk_name
    return graphql


def make_notion_integration(
    *,
    credential_id: str | None,
    credential_name: str | None,
    operation: str,
    query: str,
    page_id: str,
    block_id: str,
    page_size: int,
    adk_name: str,
    context_ref: dict[str, Any] | None,
    credential_loader: Callable[..., dict[str, Any]],
) -> Callable[[str], Any]:
    async def notion(node_input: str) -> str:
        ctx = context_ref or {"input": {"text": node_input}, "steps": {}, "last_output": node_input, "memory": {}}
        config = await asyncio.to_thread(
            credential_loader,
            str(context_ref.get("_user_id")) if context_ref else None,
            credential_id,
            credential_name,
        )
        if not config:
            raise _node_error("Integration error: credential not found for notion")
        return await run_notion_connector(
            config, operation, query, page_id, block_id, page_size, ctx, node_input
        )

    notion.__name__ = adk_name
    return notion
