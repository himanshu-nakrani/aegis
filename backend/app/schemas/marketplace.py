"""Pydantic contracts for declarative community-node packages.

The manifest format is intentionally closed: node definitions can delegate to an
existing executable adapter or describe a bounded HTTP/GraphQL action. No Python,
JavaScript, templates evaluated as code, or downloaded artifacts are accepted.
"""

from __future__ import annotations

import json
import re
from typing import Any, Literal
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.services.node_registry import NODE_TYPES_BY_ID


_SLUG = re.compile(r"^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
_NODE_ID = re.compile(r"^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
_SEMVER = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$")
_SAFE_HEADER = re.compile(r"^[A-Za-z][A-Za-z0-9-]*$")
_EXPRESSION = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
_ALLOWED_EXPRESSION_ROOTS = {"input", "last_output", "steps", "memory", "session", "item", "index", "iteration"}
_MAX_MANIFEST_BYTES = 256_000
_FORBIDDEN_CONFIG_KEYS = {
    "code",
    "credentialId",
    "credentialName",
    "knowledgeBaseId",
    "subWorkflowId",
    "sub_workflow_id",
    "workflowId",
    "promptRef",
}
_RESERVED_DATA_KEYS = {"pluginType", "pluginId", "pluginSlug", "pluginVersion", "pluginConfig"}
_SECRET_KEY_PARTS = ("secret", "password", "token", "api_key", "apikey", "authorization")


class PluginPublisher(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=128)
    url: str | None = Field(default=None, max_length=512)
    verified: Literal[False] = False

    @field_validator("url")
    @classmethod
    def publisher_url_must_be_https(cls, value: str | None) -> str | None:
        if value is not None and urlparse(value).scheme != "https":
            raise ValueError("Publisher URL must use https://")
        return value


class PluginConfigurationField(BaseModel):
    """Non-secret install-time value substituted into manifest expressions."""

    model_config = ConfigDict(extra="forbid")

    key: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
    label: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=500)
    type: Literal["string", "number", "boolean", "url"] = "string"
    required: bool = False
    default: str | float | bool | None = None
    placeholder: str | None = Field(default=None, max_length=256)

    @model_validator(mode="after")
    def default_matches_type(self):
        if self.key.lower() in _SECRET_KEY_PARTS or any(
            part in self.key.lower() for part in _SECRET_KEY_PARTS
        ):
            raise ValueError(
                f"Configuration field '{self.key}' would collect a secret. "
                "Community packages accept non-secret configuration only."
            )
        if self.default is not None:
            expected = {"string": str, "url": str, "number": (int, float), "boolean": bool}[self.type]
            if isinstance(self.default, bool) and self.type != "boolean":
                raise ValueError(f"Default for '{self.key}' does not match its type")
            if not isinstance(self.default, expected):
                raise ValueError(f"Default for '{self.key}' does not match its type")
        return self


class PluginHTTPAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["http"]
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] = "GET"
    url: str = Field(min_length=8, max_length=2048)
    headers: dict[str, str] = Field(default_factory=dict, max_length=32)
    body: str | None = Field(default=None, max_length=32_000)

    @field_validator("url")
    @classmethod
    def validate_action_url(cls, value: str) -> str:
        return validate_action_url(value)

    @field_validator("headers")
    @classmethod
    def validate_action_headers(cls, value: dict[str, str]) -> dict[str, str]:
        for name, header_value in value.items():
            if not _SAFE_HEADER.fullmatch(name) or name.lower() in {
                "host", "content-length", "connection", "transfer-encoding", "authorization",
                "proxy-authorization", "cookie",
            }:
                raise ValueError(f"Unsafe HTTP header '{name}'")
            validate_template(header_value, f"HTTP header '{name}'")
            if len(header_value) > 4096 or "\r" in header_value or "\n" in header_value:
                raise ValueError(f"HTTP header '{name}' is too long or contains a newline")
        return value

    @field_validator("body")
    @classmethod
    def validate_action_body(cls, value: str | None) -> str | None:
        if value is not None:
            validate_template(value, "HTTP body")
        return value

    @model_validator(mode="after")
    def body_requires_writing_method(self):
        if self.body is not None and self.method in {"GET", "DELETE"}:
            raise ValueError(f"{self.method} actions cannot define a request body")
        return self


class PluginGraphQLAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["graphql"]
    url: str = Field(min_length=8, max_length=2048)
    query: str = Field(min_length=1, max_length=32_000)
    variables: str | None = Field(default=None, max_length=32_000)
    operation_name: str | None = Field(default=None, max_length=128)
    headers: dict[str, str] = Field(default_factory=dict, max_length=32)

    @field_validator("url")
    @classmethod
    def validate_graphql_url(cls, value: str) -> str:
        return validate_action_url(value)

    @field_validator("headers")
    @classmethod
    def validate_graphql_headers(cls, value: dict[str, str]) -> dict[str, str]:
        # The HTTP field rules also apply to GraphQL transport headers.
        return PluginHTTPAction.validate_action_headers(value)

    @field_validator("variables")
    @classmethod
    def validate_graphql_variables(cls, value: str | None) -> str | None:
        if value is None:
            return value
        try:
            parsed = json.loads(re.sub(r"\{\{\{[^{}]*\}\}\}|\{\{[^{}]*\}\}", 'null', value))
        except json.JSONDecodeError as exc:
            raise ValueError("GraphQL variables must be a JSON object string") from exc
        if not isinstance(parsed, dict):
            raise ValueError("GraphQL variables must be a JSON object string")
        validate_template(value, "GraphQL variables")
        return value

    @model_validator(mode="after")
    def validate_graphql_operation(self):
        # Validate structure, not GraphQL execution. Braces in expressions are
        # ignored by the manifest expression parser below.
        query = _EXPRESSION.sub("template", self.query)
        if query.count("{") != query.count("}") or query.count("(") != query.count(")"):
            raise ValueError("GraphQL query has unbalanced delimiters")
        return self


class PluginNodeDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: str = Field(pattern=_NODE_ID.pattern)
    display_name: str = Field(min_length=1, max_length=128)
    description: str = Field(default="", max_length=1000)
    category: Literal["tools", "data", "llm", "flow", "quality"] = "tools"
    icon: Literal["globe", "database", "braces", "box", "sparkles"] = "box"
    adapter_type: str | None = None
    config_template: dict[str, Any] = Field(default_factory=dict)
    action: PluginHTTPAction | PluginGraphQLAction | None = None

    @model_validator(mode="after")
    def exactly_one_execution_strategy(self):
        if self.adapter_type is not None and self.adapter_type not in NODE_TYPES_BY_ID:
            # A declarative action delegates to the existing HTTP adapter and
            # records that adapter rather than inventing a runtime strategy.
            raise ValueError(f"Unknown adapter_type '{self.adapter_type}'")
        if self.action is not None:
            if self.adapter_type is not None and self.adapter_type != "tool":
                raise ValueError("Declarative actions must use the 'tool' adapter")
            self.adapter_type = "tool"
            if self.config_template:
                raise ValueError("Declarative actions configure the action, not config_template")
            return self
        if self.adapter_type is None:
            raise ValueError("Node must define an adapter_type or action")
        meta = NODE_TYPES_BY_ID.get(self.adapter_type)
        if not meta or not meta.get("executable") or self.adapter_type in {"trigger", "end", "join", "code", "sub_workflow", "integration"}:
            raise ValueError(
                f"Adapter '{self.adapter_type}' is not available to community packages"
            )
        validate_config_template(self.config_template)
        return self

    @property
    def type_id(self) -> str:
        return self.key


class PluginManifest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = 1
    slug: str = Field(pattern=_SLUG.pattern)
    name: str = Field(min_length=1, max_length=128)
    version: str = Field(pattern=_SEMVER.pattern)
    description: str = Field(min_length=1, max_length=2000)
    publisher: PluginPublisher
    category: Literal["tools", "data", "llm", "automation", "productivity", "other"] = "tools"
    license: Literal["MIT", "Apache-2.0", "BSD-3-Clause", "MPL-2.0"] = "MIT"
    homepage: str | None = Field(default=None, max_length=512)
    categories: list[Literal["http", "graphql", "templates", "data", "llm", "routing"]] = Field(default_factory=list, max_length=6)
    configuration: list[PluginConfigurationField] = Field(default_factory=list, max_length=32)
    nodes: list[PluginNodeDefinition] = Field(min_length=1, max_length=50)
    example_graph: dict[str, Any] | None = None

    @field_validator("homepage")
    @classmethod
    def homepage_must_be_https(cls, value: str | None) -> str | None:
        if value is not None and urlparse(value).scheme != "https":
            raise ValueError("Homepage must use https://")
        return value

    @field_validator("categories")
    @classmethod
    def unique_categories(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)):
            raise ValueError("Categories must be unique")
        return value

    @model_validator(mode="after")
    def validate_manifest_relationships(self):
        if self.slug == "plugin" or any(node.key == "plugin" for node in self.nodes):
            raise ValueError("The name 'plugin' is reserved and cannot be a slug or node key")
        node_keys = [node.key for node in self.nodes]
        if len(node_keys) != len(set(node_keys)):
            raise ValueError("Plugin node keys must be unique")
        config_keys = [field.key for field in self.configuration]
        if len(config_keys) != len(set(config_keys)):
            raise ValueError("Plugin configuration keys must be unique")
        declared = set(config_keys)
        for node in self.nodes:
            for used in configuration_references(node.model_dump(mode="json")):
                if used not in declared:
                    raise ValueError(f"Node '{node.key}' references undeclared configuration '{used}'")
        if self.example_graph is not None:
            _validate_example_graph(self.example_graph, self.slug, set(node_keys))
        serialized = json.dumps(self.model_dump(mode="json"), separators=(",", ":"), ensure_ascii=False)
        if len(serialized.encode("utf-8")) > _MAX_MANIFEST_BYTES:
            raise ValueError("Plugin manifest exceeds 256 KB")
        return self

    @property
    def qualified_prefix(self) -> str:
        return f"plugin:{self.slug}:"


class PluginDraftCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    manifest: dict[str, Any]


class PluginDraftUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    manifest: dict[str, Any]


class PluginInstallRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    release_id: str | None = None
    configuration: dict[str, Any] = Field(default_factory=dict)


class PluginInstallationUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool | None = None
    configuration: dict[str, Any] | None = None


class PluginUpgradeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    release_id: str | None = None


class PluginNodeView(BaseModel):
    type: str
    key: str
    label: str
    description: str
    category: str
    icon: str
    adapter_type: str
    default_data: dict[str, Any]
    executable: bool = True
    supports_expressions: bool = False
    warning: str


class PluginSummary(BaseModel):
    id: str
    slug: str
    name: str
    description: str
    version: str
    publisher: dict[str, Any]
    category: str
    categories: list[str]
    license: str
    homepage: str | None
    node_count: int
    install_count: int
    status: str
    manifest_hash: str | None
    published_at: str | None
    owned_by_current_user: bool = False
    installed_release_id: str | None = None
    installed_version: str | None = None
    latest_release_id: str | None = None
    warning: str


class PluginDetail(PluginSummary):
    manifest: dict[str, Any]
    releases: list[dict[str, Any]]


class PluginDraftView(BaseModel):
    id: str
    manifest: dict[str, Any]
    status: str
    published_version: str | None
    publication_generation: int
    created_at: str | None
    updated_at: str | None


class PluginInstallationView(BaseModel):
    id: str
    plugin_id: str
    release_id: str
    slug: str
    name: str
    version: str
    enabled: bool
    configuration: dict[str, Any]
    provenance: dict[str, Any]
    latest_release_id: str | None
    update_available: bool
    nodes: list[PluginNodeView]
    installed_at: str | None
    updated_at: str | None
    warning: str


def validate_action_url(value: str) -> str:
    """Static URL policy; runtime still performs DNS pinning and SSRF checks."""
    # Parse only the literal URL: templates are expanded and checked again by
    # the runtime SSRF guard. Parsing an unexpanded URL confuses braces/ports.
    literal_url = _EXPRESSION.sub("template", value)
    parsed = urlparse(literal_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("Action URL must be an absolute http:// or https:// URL")
    if parsed.username or parsed.password or parsed.fragment:
        raise ValueError("Action URL cannot contain credentials or a fragment")
    if parsed.hostname.lower() in {"localhost", "metadata.google.internal", "metadata.goog"}:
        raise ValueError("Action URL host is not allowed")
    if "{{" in parsed.netloc:
        raise ValueError("Action URL cannot template its scheme, host, port, or credentials")
    validate_template(value, "Action URL")
    return value


def validate_template(value: str, label: str) -> None:
    if not isinstance(value, str) or len(value) > 32_000:
        raise ValueError(f"{label} is not a bounded string")
    for expression in _EXPRESSION.finditer(value):
        path = expression.group(1).strip()
        if path == "input" or path.startswith("plugin.config."):
            continue
        if path.split(".", 1)[0] not in _ALLOWED_EXPRESSION_ROOTS:
            raise ValueError(f"{label} uses unsupported expression '{{{{{path}}}}}'")
    if value.count("{{") != len(list(_EXPRESSION.finditer(value))) or value.count("}}") != len(
        list(_EXPRESSION.finditer(value))
    ):
        raise ValueError(f"{label} contains a malformed template expression")


def configuration_references(value: Any) -> set[str]:
    found: set[str] = set()
    if isinstance(value, str):
        for match in re.finditer(r"\{\{\s*plugin\.config\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}", value):
            found.add(match.group(1))
    elif isinstance(value, dict):
        for nested in value.values():
            found.update(configuration_references(nested))
    elif isinstance(value, list):
        for nested in value:
            found.update(configuration_references(nested))
    return found


def validate_config_template(value: Any, path: str = "config_template", depth: int = 0) -> None:
    if depth > 12:
        raise ValueError("Config template nesting exceeds 12 levels")
    if isinstance(value, str):
        if len(value) > 32_000:
            raise ValueError(f"{path} string is too long")
        validate_template(value, path)
    elif isinstance(value, list):
        if len(value) > 100:
            raise ValueError(f"{path} list exceeds 100 entries")
        for index, item in enumerate(value):
            validate_config_template(item, f"{path}[{index}]", depth + 1)
    elif isinstance(value, dict):
        if len(value) > 100:
            raise ValueError(f"{path} object exceeds 100 fields")
        for key, item in value.items():
            if not isinstance(key, str) or len(key) > 128:
                raise ValueError(f"{path} contains an invalid field name")
            if key in _FORBIDDEN_CONFIG_KEYS or key in _RESERVED_DATA_KEYS:
                raise ValueError(f"Config template field '{key}' is not allowed in community packages")
            if key == "nodeType":
                raise ValueError("nodeType is supplied by the package node adapter")
            validate_config_template(item, f"{path}.{key}", depth + 1)
    elif value is not None and type(value) not in {str, int, float, bool}:
        raise ValueError(f"{path} must contain JSON scalar values only")


def _validate_example_graph(graph: dict[str, Any], slug: str, node_keys: set[str]) -> None:
    if not isinstance(graph, dict) or set(graph) - {"nodes", "edges"}:
        raise ValueError("example_graph must contain only nodes and edges")
    nodes = graph.get("nodes")
    edges = graph.get("edges")
    if not isinstance(nodes, list) or not isinstance(edges, list) or len(nodes) > 60 or len(edges) > 120:
        raise ValueError("example_graph has invalid or excessive nodes/edges")
    from app.services.graph_validation import GraphValidationError, validate_workflow_graph

    ids: set[str] = set()
    for node in nodes:
        if not isinstance(node, dict) or set(node) - {"id", "type", "position", "data"}:
            raise ValueError("example_graph nodes have unsupported fields")
        if not isinstance(node.get("id"), str) or not node["id"] or node["id"] in ids:
            raise ValueError("example_graph node IDs must be unique strings")
        ids.add(node["id"])
        data = node.get("data")
        if not isinstance(data, dict):
            raise ValueError("example_graph node data must be an object")
        node_type = data.get("nodeType")
        if isinstance(node_type, str) and node_type.startswith(f"plugin:{slug}:"):
            if node_type.rsplit(":", 1)[-1] not in node_keys:
                raise ValueError(f"example_graph references an unknown package node '{node_type}'")
        elif node_type not in NODE_TYPES_BY_ID:
            raise ValueError(f"example_graph uses unknown node type '{node_type}'")
    for edge in edges:
        if not isinstance(edge, dict) or edge.get("source") not in ids or edge.get("target") not in ids:
            raise ValueError("example_graph edge references an unknown node")
    try:
        validate_workflow_graph(graph)
    except (GraphValidationError, KeyError, TypeError) as exc:
        raise ValueError(f"Invalid example_graph: {exc}") from exc
