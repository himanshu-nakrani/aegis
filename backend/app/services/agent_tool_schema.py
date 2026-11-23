"""Agent tool references and the executable/declaration boundary of a graph."""

from __future__ import annotations

from collections import Counter
from typing import Literal, NotRequired, TypedDict
from uuid import UUID


DEFAULT_MAX_TOOL_ITERATIONS = 8
DEFAULT_TOKEN_BUDGET = 8192
DEFAULT_MAX_DELEGATIONS = 4
MAX_WORKERS = 20
MAX_DELEGATIONS = 32
SUPPORTED_AGENT_TOOL_TYPES = frozenset({"calculator", "http", "search"})
ANNOTATION_NODE_TYPES = frozenset({"note", "group"})


class NodeToolReference(TypedDict):
    kind: Literal["node"]
    nodeId: str
    requireApproval: NotRequired[bool]


class WorkflowToolReference(TypedDict):
    kind: Literal["workflow"]
    workflowId: str
    description: NotRequired[str]
    inputTemplate: NotRequired[str]
    requireApproval: NotRequired[bool]


class MCPToolReference(TypedDict):
    kind: Literal["mcp"]
    credentialId: str
    toolName: str
    requireApproval: NotRequired[bool]


ToolReference = NodeToolReference | MCPToolReference | WorkflowToolReference


class AgentToolSchemaError(ValueError):
    pass


AGENT_TOOL_CONFIG_SCHEMA = {
    "tools": {
        "type": "array",
        "default": [],
        "items": {
            "oneOf": [
                {
                    "type": "object",
                    "required": ["kind", "nodeId"],
                    "additionalProperties": False,
                    "properties": {
                        "kind": {"const": "node"},
                        "nodeId": {"type": "string", "minLength": 1},
                        "requireApproval": {"type": "boolean"},
                    },
                },
                {
                    "type": "object",
                    "required": ["kind", "credentialId", "toolName"],
                    "additionalProperties": False,
                    "properties": {
                        "kind": {"const": "mcp"},
                        "credentialId": {"type": "string", "format": "uuid"},
                        "toolName": {"type": "string", "minLength": 1},
                        "requireApproval": {"type": "boolean"},
                    },
                },
                {
                    "type": "object",
                    "required": ["kind", "workflowId"],
                    "additionalProperties": False,
                    "properties": {
                        "kind": {"const": "workflow"},
                        "workflowId": {"type": "string", "format": "uuid"},
                        "description": {"type": "string", "minLength": 1},
                        "inputTemplate": {"type": "string", "minLength": 1},
                        "requireApproval": {"type": "boolean"},
                    },
                },
            ],
        },
    },
    "maxToolIterations": {"type": "integer", "minimum": 1, "default": DEFAULT_MAX_TOOL_ITERATIONS},
    "tokenBudget": {"type": "integer", "minimum": 1, "default": DEFAULT_TOKEN_BUDGET},
    "maxDelegations": {"type": "integer", "minimum": 1, "maximum": MAX_DELEGATIONS, "default": DEFAULT_MAX_DELEGATIONS},
}


def attached_tool_node_ids(graph_json: dict | None) -> set[str]:
    """Declaration IDs referenced by agents; call validation before execution.

    This read-only extraction also works with partial capability-check graphs.
    It never mutates or removes the stored canvas declarations.
    """
    attached: set[str] = set()
    for node in (graph_json or {}).get("nodes", []):
        data = node.get("data") or {}
        if data.get("nodeType", "agent") not in {"agent", "supervisor"}:
            continue
        references = data.get("tools", [])
        if not isinstance(references, list):
            continue
        for reference in references:
            if (
                isinstance(reference, dict)
                and reference.get("kind") == "node"
                and isinstance(reference.get("nodeId"), str)
            ):
                attached.add(reference["nodeId"])
    return attached


def executable_nodes(graph_json: dict | None) -> list[dict]:
    """Workflow steps, excluding annotations and agent-attached declarations."""
    attached = attached_tool_node_ids(graph_json)
    return [
        node
        for node in (graph_json or {}).get("nodes", [])
        if (node.get("data") or {}).get("nodeType") not in ANNOTATION_NODE_TYPES
        and node.get("id") not in attached
    ]


def executable_graph(graph_json: dict | None) -> tuple[list[dict], list[dict]]:
    """Extract executable nodes/edges from an already validated graph."""
    nodes = executable_nodes(graph_json)
    node_ids = {node["id"] for node in nodes}
    edges = [
        edge
        for edge in (graph_json or {}).get("edges", [])
        if edge.get("source") in node_ids and edge.get("target") in node_ids
    ]
    return nodes, edges


def validate_agent_tool_schema(graph_json: dict) -> set[str]:
    """Validate stable references and bounds, returning attached declarations.

    MCP credential ownership, existence, and discovered tool availability require
    the workflow owner's context and are resolved by the API/runtime, not here.
    """
    nodes = graph_json.get("nodes", [])
    node_map = {node["id"]: node for node in nodes}
    id_counts = Counter(node["id"] for node in nodes)
    attached: set[str] = set()
    for node in nodes:
        data = node.get("data") or {}
        node_id = node["id"]
        if data.get("tools") and id_counts[node_id] != 1:
            raise AgentToolSchemaError(f"Agent tool references require unique node ids; '{node_id}' is ambiguous.")
        if data.get("nodeType", "agent") not in {"agent", "supervisor"}:
            if any(key in data for key in ("tools", "maxToolIterations", "tokenBudget")):
                raise AgentToolSchemaError(f"Node '{node_id}' configures agent-only tool fields.")
            if "maxDelegations" in data:
                raise AgentToolSchemaError(f"Node '{node_id}' configures supervisor-only delegation fields.")
            continue
        fields = ("maxToolIterations", "tokenBudget") if data.get("nodeType") == "agent" else ("maxToolIterations", "tokenBudget", "maxDelegations")
        for field in fields:
            maximum = MAX_DELEGATIONS if field == "maxDelegations" else None
            if field in data and (
                type(data[field]) is not int
                or data[field] <= 0
                or (maximum is not None and data[field] > maximum)
            ):
                raise AgentToolSchemaError(f"Agent '{node_id}' {field} must be a positive integer{' at most ' + str(maximum) if maximum else ''}.")
        references = data.get("tools", [])
        if not isinstance(references, list):
            raise AgentToolSchemaError(f"Agent '{node_id}' tools must be a list of stable references.")
        identities: set[tuple[str, ...]] = set()
        for reference in references:
            if not isinstance(reference, dict):
                raise AgentToolSchemaError(f"Agent '{node_id}' tool references must be objects.")
            kind = reference.get("kind")
            if kind not in {"node", "mcp", "workflow"}:
                raise AgentToolSchemaError(f"Agent '{node_id}' has an unknown tool reference kind.")
            if kind == "workflow" and data.get("nodeType") != "supervisor":
                raise AgentToolSchemaError(
                    f"Agent '{node_id}' can reference sub-workflows only as a Supervisor."
                )
            if kind == "node":
                required = {"kind", "nodeId"}
                optional = {"requireApproval"}
            elif kind == "mcp":
                required = {"kind", "credentialId", "toolName"}
                optional = {"requireApproval"}
            else:
                required = {"kind", "workflowId"}
                optional = {"requireApproval", "description", "inputTemplate"}
            if not required <= reference.keys() or reference.keys() - required - optional:
                raise AgentToolSchemaError(f"Agent '{node_id}' tools accept stable references only, not inline configuration or secrets.")
            if "requireApproval" in reference and type(reference["requireApproval"]) is not bool:
                raise AgentToolSchemaError(f"Agent '{node_id}' tool requireApproval must be a boolean.")
            if kind == "node":
                target_id = reference["nodeId"]
                if not isinstance(target_id, str) or not target_id.strip():
                    raise AgentToolSchemaError(f"Agent '{node_id}' tool nodeId must be a non-empty string.")
                if target_id == node_id:
                    raise AgentToolSchemaError(f"Agent '{node_id}' cannot reference itself as a tool.")
                if id_counts[target_id] > 1:
                    raise AgentToolSchemaError(f"Agent '{node_id}' references ambiguous tool node '{target_id}'.")
                target = node_map.get(target_id)
                if target is None:
                    raise AgentToolSchemaError(f"Agent '{node_id}' references missing tool node '{target_id}'.")
                target_data = target.get("data") or {}
                target_type = target_data.get("nodeType")
                if data.get("nodeType") == "supervisor":
                    if target_type not in {"agent", "supervisor", "tool"}:
                        raise AgentToolSchemaError(f"Supervisor '{node_id}' worker '{target_id}' must be an Agent, Supervisor, or Tool.")
                    if target_type in {"agent", "supervisor"} and not str(target_data.get("instruction") or "").strip() and not (target_data.get("promptRef") or {}).get("prompt_id"):
                        raise AgentToolSchemaError(f"Worker '{target_id}' needs an instruction or prompt reference.")
                elif target_type != "tool":
                    raise AgentToolSchemaError(f"Agent '{node_id}' reference '{target_id}' is not a Tool node.")
                tool_type = target_data.get("toolType", "calculator")
                if target_type == "tool" and (not isinstance(tool_type, str) or tool_type not in SUPPORTED_AGENT_TOOL_TYPES):
                    raise AgentToolSchemaError(f"Tool node '{target_id}' has an unsupported toolType.")
                identity = ("node", target_id)
                attached.add(target_id)
            elif kind == "workflow":
                workflow_id = reference["workflowId"]
                if not isinstance(workflow_id, str):
                    raise AgentToolSchemaError(f"Supervisor '{node_id}' workflowId must be a UUID string.")
                try:
                    workflow_uuid = UUID(workflow_id)
                except (ValueError, AttributeError) as exc:
                    raise AgentToolSchemaError(f"Supervisor '{node_id}' workflowId must be a UUID string.") from exc
                identity = ("workflow", str(workflow_uuid))
                for field in ("description", "inputTemplate"):
                    value = reference.get(field)
                    if value is not None and (not isinstance(value, str) or not value.strip()):
                        raise AgentToolSchemaError(f"Supervisor '{node_id}' {field} must be a non-empty string when configured.")
            else:
                credential_id = reference["credentialId"]
                tool_name = reference["toolName"]
                if not isinstance(credential_id, str):
                    raise AgentToolSchemaError(f"Agent '{node_id}' MCP credentialId must be a UUID string.")
                try:
                    credential_uuid = UUID(credential_id)
                except (ValueError, AttributeError) as exc:
                    raise AgentToolSchemaError(f"Agent '{node_id}' MCP credentialId must be a UUID string.") from exc
                if not isinstance(tool_name, str) or not tool_name.strip():
                    raise AgentToolSchemaError(f"Agent '{node_id}' MCP toolName must be a non-empty string.")
                identity = ("mcp", str(credential_uuid), tool_name)
            if identity in identities:
                raise AgentToolSchemaError(f"Agent '{node_id}' has a duplicate tool reference.")
            identities.add(identity)
        if data.get("nodeType") == "supervisor":
            if not str(data.get("instruction") or "").strip() and not (data.get("promptRef") or {}).get("prompt_id"):
                raise AgentToolSchemaError(f"Supervisor '{node_id}' needs an instruction or prompt reference.")
            worker_count = sum(ref.get("kind") in {"node", "workflow"} for ref in references)
            if not 1 <= worker_count <= MAX_WORKERS:
                raise AgentToolSchemaError(f"Supervisor '{node_id}' must configure 1-{MAX_WORKERS} workers.")
    for edge in graph_json.get("edges", []):
        if edge.get("source") in attached or edge.get("target") in attached:
            raise AgentToolSchemaError("Agent-attached declarations cannot have incoming or outgoing workflow edges.")
    # Agent tool declarations are disconnected. Worker nodes referenced by a
    # supervisor form a separate delegation graph; cycles cannot recurse.
    delegation = {
        node["id"]: [
            ref["nodeId"]
            for ref in (node.get("data") or {}).get("tools", [])
            if isinstance(ref, dict) and ref.get("kind") == "node"
        ]
        for node in nodes
        if (node.get("data") or {}).get("nodeType") == "supervisor"
    }
    visiting: set[str] = set()
    visited: set[str] = set()

    def _visit(node_id: str, path: list[str]) -> None:
        if node_id in visiting:
            cycle = path[path.index(node_id):] + [node_id]
            raise AgentToolSchemaError(
                "Supervisor delegation cycle detected: " + " -> ".join(cycle)
            )
        if node_id in visited:
            return
        visiting.add(node_id)
        for target_id in delegation.get(node_id, []):
            _visit(target_id, [*path, target_id])
        visiting.remove(node_id)
        visited.add(node_id)

    for supervisor_id in delegation:
        _visit(supervisor_id, [supervisor_id])
    return attached
