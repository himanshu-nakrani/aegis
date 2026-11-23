"""Server-resolved, immutable executable workflow configuration.

Only a stored version is accepted as input.  All mutable authoring references
are either materialized into ``resolved_graph_json`` or pinned in dependency
descriptors; missing references fail capture rather than selecting a fallback.
"""
from __future__ import annotations

import copy
import functools
import hashlib
import importlib.metadata
import json
import math
import platform
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.config import settings
from app.db import models
from app.db.release_models import ExecutionManifest
from app.services.credentials import SECRET_KEYS
from app.services.eval_preset_service import get_preset_config
from app.services.graph_validation import GraphValidationError, validate_workflow_graph
from app.services.llm_providers import PROVIDERS, resolve_provider_model

MANIFEST_SCHEMA_VERSION = 1
MAX_SUB_WORKFLOW_DEPTH = 8
MAX_MANIFEST_GRAPHS = 64
_LLM_NODE_TYPES = frozenset({"agent", "router", "classifier", "summarizer", "translator", "extractor", "evaluation"})
_READ_ONLY_NODE_TYPES = frozenset({
    "trigger", "end", "input_schema", "if", "switch", "filter", "transform", "set_fields",
    "json_parse", "evaluation", "guardrail", "router", "classifier", "join", "note", "group",
    "agent", "summarizer", "translator", "extractor", "kb_retrieve", "delay",
})


def release_error(status: int, code: str, message: str, *, reasons: list | None = None, current: Any = None) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message, "reasons": reasons or [], "current": current})


def _canonical_value(value: Any) -> Any:
    """Return JSON-safe content with one documented non-JSON scalar encoding.

    Object keys are sorted by ``json.dumps``. Array order is preserved. UUIDs
    and decimals become strings, datetimes become ISO-8601 UTC strings only for
    explicitly supplied provenance (capture timestamps are never hash inputs).
    """
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("Manifest/snapshot hashes require finite JSON numbers")
        return value
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError("Manifest/snapshot hashes require finite decimal values")
        return format(value, "f")
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, dict):
        return {str(key): _canonical_value(child) for key, child in value.items()}
    if isinstance(value, (list, tuple)):
        return [_canonical_value(child) for child in value]
    raise TypeError(f"Unsupported canonical JSON value: {type(value).__name__}")


def canonical_json(value: Any) -> str:
    return json.dumps(_canonical_value(value), ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def content_hash(value: Any) -> str:
    return "sha256:" + hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def graph_hash(graph: dict) -> str:
    return content_hash(graph)


def _looks_like_uuid(value: Any) -> bool:
    try:
        UUID(str(value))
        return True
    except (ValueError, TypeError):
        return False


def _public_value(value: Any, *, secret: bool = False) -> Any:
    if isinstance(value, dict):
        return {
            str(key): None if secret or key in SECRET_KEYS or key in {"headers", "env", "authorization", "cookie"} else _public_value(child)
            for key, child in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_public_value(child, secret=secret) for child in value]
    return None if secret else _canonical_value(value)


def public_credential_config(config: dict | None) -> dict:
    """Public endpoint/binding configuration only; secret fields become null."""
    return _public_value(config or {})


def _tool_schema_hash(node: dict, credential: models.Credential | None, tool_name: str | None = None) -> str:
    cached = (credential.mcp_tool_cache or {}) if credential else {}
    tools = cached.get("tools") or []
    schema = next((row for row in tools if row.get("name") == tool_name), None)
    return content_hash(schema or {"node_id": node.get("id"), "data": _public_value(node.get("data") or {})})


def _credential_descriptor(db: Session, user_id: UUID, raw_id: Any, data: dict, node_id: str) -> dict | None:
    if not raw_id:
        return None
    try:
        credential_id = UUID(str(raw_id))
    except (ValueError, TypeError) as exc:
        raise release_error(422, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' has an invalid credential reference") from exc
    credential = db.query(models.Credential).filter(models.Credential.id == credential_id, models.Credential.user_id == user_id).first()
    if credential is None:
        raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' credential is unavailable")
    return {
        "credential_id": str(credential.id), "credential_type": credential.type,
        "execution_generation": int(getattr(credential, "execution_generation", 1)),
        "public_config": public_credential_config(credential.config),
        "public_config_hash": content_hash(public_credential_config(credential.config)),
    }


def _knowledge_descriptor(db: Session, user_id: UUID, data: dict, workflow_id: UUID, node_id: str, graph: dict) -> dict | None:
    source = str(data.get("kbSource") or ("library" if data.get("knowledgeBaseId") else "inline"))
    if source == "inline":
        return {"scope_kind": "inline", "content_hash": content_hash(data.get("kbDocuments") or []), "settings": _public_value({key: data.get(key) for key in ("kbTopK", "kbMethod")})}
    scope_id = data.get("knowledgeBaseId") if source == "library" else str(workflow_id)
    try:
        scope_uuid = UUID(str(scope_id))
        from app.services.knowledge_revisions import assert_revision_allowed, resolve_active_revision
        inherited_pin = data.get("_releaseKnowledgePin")
        if inherited_pin:
            if inherited_pin.get("scope_id") != str(scope_uuid):
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Knowledge binding changed while inheriting a repair pin")
            resolved = {key: inherited_pin.get(key) for key in ("revision_id", "content_hash", "settings_hash", "scope_kind", "scope_id")}
        else:
            kwargs = {"knowledge_base_id": scope_uuid} if source == "library" else {"workflow_id": scope_uuid}
            resolved = resolve_active_revision(db, user_id, **kwargs)
        stamp = assert_revision_allowed(db, user_id, UUID(resolved["revision_id"]))
    except HTTPException:
        raise
    except (ValueError, TypeError) as exc:
        raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' knowledge dependency is unavailable") from exc
    retrieval = {
        "kbTopK": data.get("kbTopK"), "kbMethod": data.get("kbMethod"),
        "settings_hash": resolved["settings_hash"],
    }
    return {
        **resolved, "access_generation": stamp.access_generation,
        "valid_until": _canonical_value(stamp.valid_until), "retrieval": retrieval,
    }


def _resolve_node(db: Session, user_id: UUID, workflow_id: UUID, node: dict, inherited: dict[str, Any] | None = None) -> tuple[dict, dict[str, Any]]:
    node = copy.deepcopy(node)
    data = node.get("data") or {}
    node_id = str(node.get("id") or "")
    node_type = str(data.get("nodeType") or "agent")
    descriptor: dict[str, Any] = {"node_id": node_id, "node_type": node_type}
    inherited = inherited or {}
    inherited_prompt = (inherited.get("prompts") or {}).get(str(node_id))
    inherited_knowledge = (inherited.get("knowledge") or {}).get(str(node_id))
    ref = data.get("promptRef") or data.get("prompt_ref")
    if ref:
        try:
            prompt_id = UUID(str(ref.get("prompt_id") or ref.get("promptId")))
        except (ValueError, TypeError, AttributeError) as exc:
            raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' prompt reference is invalid") from exc
        prompt = db.query(models.Prompt).filter(models.Prompt.id == prompt_id, models.Prompt.user_id == user_id).first()
        if prompt is None:
            raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' prompt is unavailable")
        version_number = inherited_prompt.get("version") if inherited_prompt else (ref.get("version") or prompt.current_version)
        version = db.query(models.PromptVersion).filter(models.PromptVersion.prompt_id == prompt.id, models.PromptVersion.version == version_number).first()
        if version is None:
            raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' prompt version is unavailable")
        data["instruction"] = version.template
        descriptor["prompt"] = {
            "prompt_id": str(prompt.id), "prompt_version_id": str(version.id),
            "version": version.version, "template_hash": content_hash(version.template),
        }
    if node_type == "evaluation":
        preset_id = data.get("evalCustomPresetId") or data.get("evalPreset")
        if preset_id and str(preset_id) not in {"rag_quality", "support_tone", "code_safety"}:
            config = get_preset_config(db, user_id, str(preset_id))
            if config is None:
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' evaluation preset is unavailable")
            data["criteria"] = config["criteria"]
            data["evalInstruction"] = config["instruction"]
            data["scoreWeights"] = config["score_weights"]
            descriptor["evaluation_preset"] = {"preset_id": str(preset_id), **config, "hash": content_hash(config)}
    if node_type == "guardrail":
        rules = dict(data.get("rules") or {})
        policy_id = rules.get("policy_id") or data.get("policyId")
        if policy_id:
            try:
                policy_uuid = UUID(str(policy_id))
            except (ValueError, TypeError) as exc:
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' guardrail policy is unavailable") from exc
            policy = db.query(models.GuardrailPolicy).filter(models.GuardrailPolicy.id == policy_uuid, models.GuardrailPolicy.user_id == user_id).first()
            if policy is None:
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' guardrail policy is unavailable")
            data["rules"] = {**(policy.rules_json or {}), **rules}
            descriptor["guardrail"] = {"policy_id": str(policy.id), "rules": data["rules"], "rules_hash": content_hash(data["rules"])}
    if node_type == "trigger" and data.get("workflowGuardrailPolicyId"):
        policy_id = data["workflowGuardrailPolicyId"]
        policy = db.query(models.GuardrailPolicy).filter(models.GuardrailPolicy.id == UUID(str(policy_id)), models.GuardrailPolicy.user_id == user_id).first()
        if policy is None:
            raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Workflow guardrail policy is unavailable")
        descriptor["guardrail"] = {
            "policy_id": str(policy.id), "rules": policy.rules_json or {},
            "rules_hash": content_hash(policy.rules_json or {}),
        }
    credentials: list[dict] = []
    for key in ("credentialId",):
        resolved = _credential_descriptor(db, user_id, data.get(key), data, node_id)
        if resolved:
            credentials.append(resolved)
    for binding in data.get("approvalNotifications") or []:
        resolved = _credential_descriptor(db, user_id, binding.get("credentialId"), binding, node_id)
        if resolved:
            credentials.append(resolved)
    for tool in data.get("tools") or []:
        if isinstance(tool, dict) and tool.get("kind") == "mcp":
            resolved = _credential_descriptor(db, user_id, tool.get("credentialId"), tool, node_id)
            if resolved is None:
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' MCP credential is unavailable")
            credential = db.query(models.Credential).filter(models.Credential.id == UUID(resolved["credential_id"])).first()
            descriptor.setdefault("tools", []).append({
                "kind": "mcp", "tool_name": tool.get("toolName"), "credential_id": resolved["credential_id"],
                "schema_hash": _tool_schema_hash(node, credential, tool.get("toolName")),
            })
            credentials.append(resolved)
        elif isinstance(tool, dict) and tool.get("kind") == "node":
            descriptor.setdefault("tools", []).append({"kind": "node", "node_id": tool.get("nodeId")})
    if credentials:
        descriptor["credentials"] = credentials
    if node_type == "tool":
        descriptor["tool"] = {"tool_type": data.get("toolType"), "schema_hash": _tool_schema_hash(node, None)}
    if node_type in _LLM_NODE_TYPES:
        provider = str(data.get("provider") or data.get("modelProvider") or "google").lower()
        if provider == "gemini":
            provider = "google"
        if provider not in PROVIDERS:
            raise release_error(422, "INVALID_RELEASE_CONFIG", f"Node '{node_id}' uses an unknown provider")
        if provider != "google" and not str(data.get("model") or "").strip():
            from app.services.llm_providers.registry import get_spec
            data["model"] = get_spec(provider).default_models[0]
        if not data.get("model"):
            data["model"] = settings.gemini_model
        data["provider"] = provider
        pm = resolve_provider_model(data, {"_user_id": str(user_id)})
        descriptor["provider"] = {"provider": pm.provider, "model": pm.model, "api_base": data.get("apiBase") or pm.api_base}
        if not credentials:
            credential_ref = data.get("credentialId") or data.get("modelCredentialId") or data.get("credentialName")
            credential = db.query(models.Credential).filter(models.Credential.user_id == user_id, models.Credential.type == provider, models.Credential.name == credential_ref).first() if provider != "google" and credential_ref and not _looks_like_uuid(credential_ref) else None
            if credential is None and credential_ref and _looks_like_uuid(credential_ref):
                credential = db.query(models.Credential).filter(models.Credential.id == UUID(str(credential_ref)), models.Credential.user_id == user_id).first()
            if credential:
                descriptors = _credential_descriptor(db, user_id, credential.id, data, node_id)
                credentials.append(descriptors)
                descriptor["credentials"] = credentials
    if node_type == "sub_workflow":
        raw_id = data.get("subWorkflowId")
        if not raw_id:
            raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' has no sub-workflow reference")
        inherited_child = (inherited.get("sub_workflows") or {}).get(node_id)
        if inherited_child:
            child_version_id = UUID(str(inherited_child["workflow_version_id"]))
            data["_releaseSubWorkflowVersion"] = str(child_version_id)
        else:
            try:
                child_workflow_id = UUID(str(raw_id))
            except (ValueError, TypeError) as exc:
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{node_id}' has an invalid sub-workflow reference") from exc
            child_workflow, child_version = _child_version(db, user_id, child_workflow_id, 0)
            descriptor["sub_workflow"] = {
                "workflow_id": str(child_workflow.id),
                "workflow_version_id": str(child_version.id),
            }
    if node_type == "kb_retrieve":
        if inherited_knowledge:
            data["_releaseKnowledgePin"] = copy.deepcopy(inherited_knowledge)
        descriptor["knowledge"] = _knowledge_descriptor(db, user_id, data, workflow_id, node_id, {})
    node["data"] = data
    return node, descriptor


from app.services.workflow_versions import draft_version
def _child_version(db: Session, user_id: UUID, workflow_id: UUID, parent_depth: int) -> tuple[models.Workflow, models.WorkflowVersion]:
    workflow = db.query(models.Workflow).filter(models.Workflow.id == workflow_id, models.Workflow.user_id == user_id).first()
    if workflow is None:
        raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Referenced sub-workflow is unavailable")
    version_id = getattr(workflow, "draft_version_id", None)
    version = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == version_id, models.WorkflowVersion.workflow_id == workflow.id).first() if version_id else None
    if version is None:
        version = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.workflow_id == workflow.id).order_by(models.WorkflowVersion.version_number.desc()).first()
    if version is None:
        raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Referenced sub-workflow has no stored version")
    if parent_depth >= MAX_SUB_WORKFLOW_DEPTH:
        raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Sub-workflow nesting exceeds the execution depth bound")
    return workflow, version


def _resolve_graph_tree(db: Session, user_id: UUID, version: models.WorkflowVersion, *, inherited: dict[str, Any] | None = None, stack: tuple[UUID, ...] = (), depth: int = 0) -> tuple[dict, list[dict]]:
    if version.workflow_id in stack:
        raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Sub-workflow dependency cycle detected")
    graph = copy.deepcopy(version.graph_json or {})
    original_nodes = graph.get("nodes") or []
    descriptors: list[dict] = []
    child_ids: dict[tuple[str, str], UUID] = {}
    for raw in original_nodes:
        data = raw.get("data") or {}
        if data.get("nodeType") not in {"sub_workflow", "loop", "iteration"}:
            continue
        raw_id = data.get("subWorkflowId")
        if not raw_id:
            continue
        try:
            child_workflow_id = UUID(str(raw_id))
        except (ValueError, TypeError) as exc:
            raise release_error(409, "DEPENDENCY_UNAVAILABLE", f"Node '{raw.get('id')}' has an invalid sub-workflow reference") from exc
        key = (str(raw.get("id")), "sub_workflow")
        inherited_version = ((inherited or {}).get("sub_workflows") or {}).get(str(raw.get("id")))
        child_workflow, child_version = _child_version(db, user_id, child_workflow_id, depth)
        if inherited_version:
            pinned = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == UUID(inherited_version["workflow_version_id"]), models.WorkflowVersion.workflow_id == child_workflow_id).first()
            if pinned is None:
                raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Inherited sub-workflow pin is unavailable")
            child_version = pinned
        child_ids[key] = child_version.id
    resolved_nodes = []
    for raw in original_nodes:
        data = raw.get("data") or {}
        if data.get("nodeType") == "kb_retrieve" and inherited:
            pin = (inherited.get("knowledge") or {}).get(str(raw.get("id")))
            if pin:
                raw = {**raw, "data": {**copy.deepcopy(data), "_releaseKnowledgePin": pin}}
        resolved_nodes.append(raw)
    original_nodes = resolved_nodes
    # Child manifests are recursively sealed first. Their top-level graphs are
    # inlined and marked with their source identity; the execution handler never
    # needs to select a current child draft.
    new_nodes: list[dict] = []
    for raw in original_nodes:
        resolved, descriptor = _resolve_node(db, user_id, version.workflow_id, raw, inherited=inherited)
        data = resolved.get("data") or {}
        key = (str(raw.get("id")), "sub_workflow")
        if key in child_ids:
            workflow, child_version = _child_version(db, user_id, UUID(str(data["subWorkflowId"])), depth)
            child_version = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == child_ids[key]).first()
            child_graph, child_descriptors = _resolve_graph_tree(db, user_id, child_version, inherited=inherited, stack=(*stack, version.workflow_id), depth=depth + 1)
            data["_resolvedSubWorkflowVersionId"] = str(child_version.id)
            data["_resolvedSubWorkflowGraph"] = child_graph
            descriptor["sub_workflow"] = {
                "workflow_id": str(child_workflow.id), "workflow_version_id": str(child_version.id),
                "graph_hash": graph_hash(child_version.graph_json or {}), "dependencies": child_descriptors,
            }
            resolved["data"] = data
        new_nodes.append(resolved)
        descriptors.append(descriptor)
    graph["nodes"] = new_nodes
    try:
        validate_workflow_graph(graph)
    except GraphValidationError as exc:
        raise release_error(422, "INVALID_RELEASE_CONFIG", str(exc)) from exc
    return graph, descriptors


@functools.lru_cache(maxsize=1)
def runtime_fingerprint() -> str:
    """Stable process-independent fingerprint of execution code and libraries."""
    root = Path(__file__).resolve().parents[1]
    files = [
        root / "services" / name for name in (
            "executor.py", "compiler.py", "node_handlers.py", "sub_workflow.py", "workflow_context.py",
            "llm_providers/__init__.py", "eval_runner.py", "eval_deterministic.py", "knowledge_revisions.py",
        )
    ]
    code_hashes = {path.relative_to(root).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest() for path in files if path.is_file()}
    packages = {}
    for package in ("google-adk", "google-genai", "litellm", "sqlalchemy", "pydantic"):
        try:
            packages[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            packages[package] = "unavailable"
    return content_hash({"schema": MANIFEST_SCHEMA_VERSION, "python": platform.python_version(), "code": code_hashes, "packages": packages})


def create_execution_manifest(db: Session, user_id: UUID, workflow_id: UUID, version_id: UUID, *, inherited_dependencies: dict | None = None, commit: bool = True) -> ExecutionManifest:
    """Resolve and seal a manifest; caller may include it in a wider transaction."""
    version = db.query(models.WorkflowVersion).join(models.Workflow, models.Workflow.id == models.WorkflowVersion.workflow_id).filter(
        models.WorkflowVersion.id == version_id, models.WorkflowVersion.workflow_id == workflow_id,
        models.Workflow.user_id == user_id, models.Workflow.id == workflow_id,
    ).first()
    if version is None:
        raise release_error(404, "VERSION_NOT_FOUND", "Stored workflow version not found")
    resolved, dependencies = _resolve_graph_tree(db, user_id, version, inherited=inherited_dependencies)
    dependency_payload = {"nodes": dependencies, "schema_version": MANIFEST_SCHEMA_VERSION}
    runtime = runtime_fingerprint()
    body = {
        "schema_version": MANIFEST_SCHEMA_VERSION, "workflow_id": str(workflow_id),
        "workflow_version_id": str(version.id), "graph_hash": graph_hash(version.graph_json or {}),
        "resolved_graph": resolved, "dependencies": dependency_payload, "runtime_fingerprint": runtime,
    }
    row = ExecutionManifest(
        user_id=user_id, workflow_id=workflow_id, workflow_version_id=version.id,
        schema_version=MANIFEST_SCHEMA_VERSION, graph_hash=body["graph_hash"],
        content_hash=content_hash(body), dependency_hash=content_hash(dependency_payload),
        runtime_fingerprint=runtime, resolved_graph_json=resolved, dependencies_json=dependency_payload,
        sealed_at=datetime.now(timezone.utc),
    )
    existing = db.query(ExecutionManifest).filter(
        ExecutionManifest.workflow_version_id == version.id,
        ExecutionManifest.content_hash == row.content_hash,
        ExecutionManifest.runtime_fingerprint == runtime,
    ).first()
    if existing is not None:
        return existing
    db.add(row)
    db.flush()
    if commit:
        db.commit()
        db.refresh(row)
    return row


def get_execution_manifest(db: Session, user_id: UUID, manifest_id: UUID, *, workflow_id: UUID | None = None) -> ExecutionManifest:
    query = db.query(ExecutionManifest).filter(ExecutionManifest.id == manifest_id, ExecutionManifest.user_id == user_id)
    if workflow_id is not None:
        query = query.filter(ExecutionManifest.workflow_id == workflow_id)
    row = query.first()
    if row is None:
        raise release_error(404, "MANIFEST_NOT_FOUND", "Execution manifest not found")
    return row


def assert_manifest_current(db: Session, user_id: UUID, manifest: ExecutionManifest) -> list[dict]:
    """Return precise drift reasons without replacing any captured dependency."""
    reasons: list[dict] = []
    version = db.query(models.WorkflowVersion).filter(models.WorkflowVersion.id == manifest.workflow_version_id, models.WorkflowVersion.workflow_id == manifest.workflow_id).first()
    if version is None:
        return [{"code": "DEPENDENCY_UNAVAILABLE", "dependency": "workflow_version"}]
    if graph_hash(version.graph_json or {}) != manifest.graph_hash:
        reasons.append({"code": "CANDIDATE_CHANGED", "expected_hash": manifest.graph_hash, "current_hash": graph_hash(version.graph_json or {})})
    if manifest.runtime_fingerprint != runtime_fingerprint():
        reasons.append({"code": "RUNTIME_CHANGED", "expected": manifest.runtime_fingerprint, "current": runtime_fingerprint()})
    try:
        fresh_graph, fresh_dependencies = _resolve_graph_tree(db, user_id, version)
    except HTTPException as exc:
        reasons.append({"code": "DEPENDENCY_UNAVAILABLE", "message": str(exc.detail)})
        return reasons
    if manifest.resolved_graph_json != fresh_graph:
        reasons.append({"code": "DEPENDENCY_CHANGED", "scope": "resolved_graph"})
    previous_nodes = manifest.dependencies_json.get("nodes") or []
    if len(previous_nodes) != len(fresh_dependencies):
        reasons.append({"code": "DEPENDENCY_CHANGED", "scope": "node_count"})
    for previous, current in zip(previous_nodes, fresh_dependencies):
        if previous != current:
            reasons.append({"code": "DEPENDENCY_CHANGED", "node_id": previous.get("node_id"), "expected_hash": content_hash(previous), "current_hash": content_hash(current)})
    return reasons


def manifest_dependency_summary(manifest: ExecutionManifest) -> dict:
    knowledge = []
    prompts = []
    sub_workflows = []
    def visit(nodes: list[dict]):
        for descriptor in nodes:
            if descriptor.get("knowledge") and descriptor["knowledge"].get("revision_id"):
                knowledge.append(descriptor["knowledge"])
            if descriptor.get("prompt"):
                prompts.append(descriptor["prompt"])
            if descriptor.get("sub_workflow"):
                sub_workflows.append(descriptor["sub_workflow"])
                visit(descriptor["sub_workflow"].get("dependencies") or [])
    visit(manifest.dependencies_json.get("nodes") or [])
    return {"knowledge_revision_ids": [row["revision_id"] for row in knowledge], "knowledge": knowledge, "prompts": prompts, "sub_workflows": sub_workflows}


def read_only_preflight(manifest: ExecutionManifest) -> list[dict]:
    """Static effect admission; runtime integration must enforce the same policy."""
    reasons: list[dict] = []
    nodes = manifest.resolved_graph_json.get("nodes") or []
    for node in nodes:
        data = node.get("data") or {}
        node_type = data.get("nodeType") or "agent"
        node_id = str(node.get("id") or "")
        if node_type not in _READ_ONLY_NODE_TYPES:
            reasons.append({"code": "UNSAFE_EVALUATION", "node_id": node_id, "reason": f"node_type_{node_type}_requires_effect_isolation"})
        if node_type == "tool" and data.get("toolType") not in {"calculator"}:
            reasons.append({"code": "UNSAFE_EVALUATION", "node_id": node_id, "reason": "tool_capability_not_verified_read_only"})
        if (data.get("tools") or []) and any(tool.get("kind") != "node" for tool in data.get("tools") or []):
            reasons.append({"code": "UNSAFE_EVALUATION", "node_id": node_id, "reason": "external_agent_tool_requires_reviewed_fixtures"})
        if node_type == "kb_retrieve" and data.get("kbSource") == "inline":
            # Inline material is immutable graph configuration and needs no source read.
            continue
    return reasons


def integrate_manifests(
    db: Session, *, user_id: UUID, workflow: models.Workflow,
    base_version: models.WorkflowVersion, candidate_version: models.WorkflowVersion,
    repair_id: UUID, proposal_id: UUID, dependency_diff: dict | None = None,
) -> dict[str, str]:
    """Seal a paired repair configuration without selecting fresh pins twice."""
    if base_version.id == candidate_version.id or base_version.workflow_id != workflow.id or candidate_version.workflow_id != workflow.id:
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Repair manifests require distinct stored versions of this workflow")
    if candidate_version.version_kind != "repair_candidate":
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Candidate evidence requires an immutable repair-candidate version")
    provenance = candidate_version.provenance_json or {}
    if provenance.get("repair_id") != str(repair_id) or provenance.get("proposal_id") != str(proposal_id) or provenance.get("base_version_id") != str(base_version.id):
        raise release_error(409, "DEPENDENCY_UNAVAILABLE", "Candidate provenance does not match the reviewed repair proposal")
    base = create_execution_manifest(db, user_id, workflow.id, base_version.id, commit=False)
    inherited = {}
    for descriptor in base.dependencies_json.get("nodes") or []:
        if descriptor.get("knowledge"):
            inherited.setdefault("knowledge", {})[str(descriptor.get("node_id"))] = descriptor["knowledge"]
        if descriptor.get("sub_workflow"):
            inherited.setdefault("sub_workflows", {})[str(descriptor.get("node_id"))] = {
                "workflow_version_id": descriptor["sub_workflow"]["workflow_version_id"]
            }
        if descriptor.get("prompt"):
            inherited.setdefault("prompts", {})[str(descriptor.get("node_id"))] = descriptor["prompt"]
    candidate = create_execution_manifest(
        db, user_id, workflow.id, candidate_version.id,
        inherited_dependencies=inherited, commit=False,
    )
    if not isinstance(base.resolved_graph_json, dict) or not base.resolved_graph_json.get("nodes") or not isinstance(candidate.resolved_graph_json, dict) or not candidate.resolved_graph_json.get("nodes"):
        raise release_error(422, "INVALID_RELEASE_CONFIG", "Base and candidate manifests must contain executable resolved graphs")
    if base.workflow_version_id != base_version.id or candidate.workflow_version_id != candidate_version.id or base.id == candidate.id:
        raise release_error(503, "DEPENDENCY_UNAVAILABLE", "Manifest integration did not preserve the immutable version pair")
    return {"base_manifest_id": str(base.id), "candidate_manifest_id": str(candidate.id)}
