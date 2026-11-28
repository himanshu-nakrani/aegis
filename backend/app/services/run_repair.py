"""Fix this run: consent, a reviewable candidate, a frozen comparison, adoption.

Nothing here publishes a workflow or rotates an invoke key. A passing
comparison still leaves publication to the quality-gated release path.
"""

from __future__ import annotations

import json
import re
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from threading import Lock
from time import monotonic
from typing import Callable
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.config import settings
from app.db import models
from app.services.credentials import get_user_credential
from app.services.draft_graph import (
    DraftConflict,
    adopt_draft,
    append_repair_candidate,
    authoring_version,
    graph_hash,
)
from app.services.evaluation_fixtures import INTEGRATION_SCHEMAS, FixtureMismatch, FixtureReplay, get_set
from app.services.graph_validation import GraphValidationError, validate_workflow_graph
from app.services.knowledge_revisions import KnowledgeAccessDenied, assert_revision_allowed
from app.services.node_handlers import WorkflowInputError
from app.services.paired_evidence import (
    ComparisonMode, Evaluator, ExactBudget, POLICY, freeze_exact_cases, reduce_exact_pairs, score_pair,
)
from app.services.repair_review import context_inventory, resolve_evidence_prompts, review_graph
from app.services.workflow_capabilities import validate_mcp_tool_bindings

ArmRunner = Callable[..., str]

READ_ONLY_NODE_TYPES = frozenset({
    "trigger", "end", "note", "join", "transform", "json_parse",
    "input_schema", "set_fields", "filter", "if", "switch", "memory_retrieve",
})
MODEL_NODE_TYPES = frozenset({"agent", "router", "classifier"})


class ExecutionDeferred(Exception):
    """The default runner does not invent outputs."""


def _has_model_nodes(graph: dict) -> bool:
    return any((node.get("data") or {}).get("nodeType") in MODEL_NODE_TYPES for node in graph.get("nodes", []))


def _blocked_nodes(graph: dict, *, fixtures: bool = False, allow_models: bool = True) -> list[str]:
    blocked = []
    nodes = {node["id"]: node.get("data") or {} for node in graph.get("nodes", [])}

    def safe_agent_tool(ref: dict) -> bool:
        if not isinstance(ref, dict) or ref.get("kind") != "node" or ref.get("requireApproval"):
            return False
        tool = nodes.get(ref.get("nodeId"), {})
        return tool.get("nodeType") == "tool" and (
            tool.get("toolType", "calculator") == "calculator" or (fixtures and tool.get("toolType") == "http")
        )

    for node in graph.get("nodes", []):
        data = node.get("data") or {}
        kind = data.get("nodeType")
        if kind in READ_ONLY_NODE_TYPES:
            continue
        if allow_models and kind in MODEL_NODE_TYPES:
            provider = str(data.get("provider") or data.get("modelProvider") or "google").strip().lower()
            model = str(data.get("model") or settings.gemini_model).strip()
            if (
                provider in {"google", "gemini"} and re.fullmatch(r"gemini-(?:2\.0|2\.5)-flash(?:-[a-z0-9-]+)?", model)
                and not (data.get("apiBase") or data.get("api_base"))
                and (not data.get("tools") or (kind == "agent" and all(safe_agent_tool(ref) for ref in data["tools"])))
            ):
                continue
        if kind == "tool" and data.get("toolType", "calculator") == "calculator":
            continue
        if kind == "memory_store" and data.get("memoryPersistent") is False:
            continue
        if fixtures:
            if kind == "integration" and str(data.get("integrationType") or "slack").lower() in INTEGRATION_SCHEMAS:
                continue
            if kind == "human_approval" or (kind == "tool" and data.get("toolType") == "http"):
                continue
        if (
            kind == "kb_retrieve"
            and data.get("kbSource", "inline") == "inline"
            and data.get("kbMethod", "bm25") in {"bm25", "keyword"}
        ):
            continue
        blocked.append(node["id"])
    return blocked


class ModelBudgetExceeded(Exception):
    pass


class ModelValidationBudget:
    def __init__(self, limit: int, reserved: int = 0):
        self.limit = limit
        self.reserved = reserved
        self.exhausted = False
        self.lock = Lock()

    def arm_config(self, timeout: float):
        from google.genai import types

        deadline = monotonic() + timeout

        def configure(*payload) -> dict:
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise TimeoutError()
            # Reserve serialized prompt bytes conservatively, not estimated billed usage.
            prompt = len(json.dumps(payload, ensure_ascii=False, default=str).encode()) + 1024
            with self.lock:
                output = min(2048, self.limit - self.reserved - prompt)
                if output < 1:
                    self.exhausted = True
                    raise ModelBudgetExceeded()
                self.reserved += prompt + output
            return {
                "max_output_tokens": output,
                "thinking_config": types.ThinkingConfig(thinking_budget=0),
                "http_options": types.HttpOptions(
                    timeout=max(1, int(remaining * 1000)), retry_options=types.HttpRetryOptions(attempts=1),
                ),
            }

        return configure


def _owned_run(db: Session, user_id: UUID, run_id: UUID) -> models.WorkflowRun:
    run = (
        db.query(models.WorkflowRun)
        .join(models.WorkflowVersion)
        .join(models.Workflow)
        .filter(models.WorkflowRun.id == run_id, models.Workflow.user_id == user_id)
        .first()
    )
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found")
    if run.status not in {"completed", "failed", "cancelled"}:
        raise HTTPException(status_code=409, detail="Repair requires a terminal run")
    return run


def _repair(db: Session, user_id: UUID, repair_id: UUID) -> models.RunRepair:
    repair = (
        db.query(models.RunRepair)
        .filter(models.RunRepair.id == repair_id, models.RunRepair.user_id == user_id)
        .first()
    )
    if repair is None:
        raise HTTPException(status_code=404, detail="Repair not found")
    return repair


def require_current_base(db: Session, repair: models.RunRepair) -> None:
    workflow = models.Workflow
    matched = db.execute(update(workflow).where(
        workflow.id == repair.workflow_id, workflow.user_id == repair.user_id,
        workflow.draft_revision == repair.base_draft_revision,
        workflow.draft_version_id == repair.base_version_id,
    ).values(draft_revision=workflow.draft_revision)).rowcount
    if matched != 1:
        raise HTTPException(409, {"code": "base_changed", "message": "The saved draft changed. Open a new repair."})
    db.refresh(repair)
    if repair.state == "evidence_erased":
        raise HTTPException(409, {"code": "evidence_erased"})


def open_repair(db: Session, *, user_id: UUID, source_run_id: UUID) -> models.RunRepair:
    run = _owned_run(db, user_id, source_run_id)
    version = run.version
    workflow = version.workflow
    draft = authoring_version(db, workflow)
    if draft is None:
        raise HTTPException(status_code=409, detail="Workflow has no draft")
    repair = models.RunRepair(
        user_id=user_id,
        workflow_id=workflow.id,
        source_run_id=run.id,
        base_version_id=draft.id,
        base_graph_hash=draft.graph_hash or graph_hash(draft.graph_json),
        base_draft_revision=int(workflow.draft_revision or 0),
        state="open",
    )
    db.add(repair)
    db.flush()
    return repair


def record_context(
    db: Session,
    repair: models.RunRepair,
    *,
    consent: list[str],
    bundle_hash: str | None = None,
) -> models.RunRepairContext:
    require_current_base(db, repair)
    if not bundle_hash and not {"input", "output"}.issubset(consent):
        raise HTTPException(status_code=422, detail="Consent must include input and output")
    db.expire_all()
    bundle = context_inventory(db, repair, consent) if bundle_hash else {}
    if bundle_hash and bundle_hash != bundle["bundle_hash"]:
        raise HTTPException(409, {"code": "context_changed"})
    ordinal = (
        db.query(models.RunRepairContext)
        .filter(models.RunRepairContext.repair_id == repair.id)
        .count()
    )
    context = models.RunRepairContext(
        repair_id=repair.id,
        ordinal=ordinal + 1,
        redacted_bundle_json=bundle,
        consent_json={"categories": sorted(set(consent)), "bundle_hash": bundle_hash},
    )
    db.add(context)
    if repair.state == "open":
        repair.state = "context_ready"
    db.flush()
    return context


def add_proposal(
    db: Session,
    repair: models.RunRepair,
    *,
    graph: dict,
    origin: str,
    diagnosis: dict | None = None,
) -> models.RunRepairProposal:
    if repair.state not in {"open", "context_ready", "proposed", "candidate"}:
        raise HTTPException(status_code=409, detail="Open a new repair to revise this candidate")
    require_current_base(db, repair)
    base = db.get(models.WorkflowVersion, repair.base_version_id)
    review_graph(base.graph_json, graph, db=db, owner_id=repair.user_id)
    try:
        validate_workflow_graph(graph)
        validate_mcp_tool_bindings(graph, db, repair.user_id)
    except GraphValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    ordinal = (
        db.query(models.RunRepairProposal)
        .filter(models.RunRepairProposal.repair_id == repair.id)
        .count()
    )
    proposal = models.RunRepairProposal(
        repair_id=repair.id,
        ordinal=ordinal + 1,
        origin=origin,
        diagnosis_json=diagnosis,
        proposed_graph_json=graph,
        proposed_graph_hash=graph_hash(graph),
    )
    db.add(proposal)
    repair.state = "proposed"
    db.flush()
    return proposal


def create_candidate(db: Session, repair: models.RunRepair, *, proposal_id: UUID | None = None) -> models.WorkflowVersion:
    require_current_base(db, repair)
    proposal = (
        db.query(models.RunRepairProposal)
        .filter(models.RunRepairProposal.repair_id == repair.id)
        .order_by(models.RunRepairProposal.ordinal.desc())
        .first()
    )
    if proposal is None or not proposal.proposed_graph_json:
        raise HTTPException(status_code=409, detail="Repair has no proposal")
    if proposal_id is not None and proposal.id != proposal_id:
        raise HTTPException(409, {"code": "proposal_changed"})
    if repair.state == "candidate" and repair.candidate_version_id:
        return db.get(models.WorkflowVersion, repair.candidate_version_id)
    if repair.state != "proposed":
        raise HTTPException(409, {"code": "proposal_unavailable"})
    base = db.get(models.WorkflowVersion, repair.base_version_id)
    review_graph(base.graph_json, proposal.proposed_graph_json, db=db, owner_id=repair.user_id)
    resolve_evidence_prompts(db, repair.user_id, proposal.proposed_graph_json)
    workflow = db.get(models.Workflow, repair.workflow_id)
    if workflow is None:
        raise HTTPException(status_code=404, detail="Workflow not found")
    draft_before = workflow.draft_version_id
    revision_before = workflow.draft_revision
    published_before = workflow.published_version_id
    version = append_repair_candidate(db, workflow, proposal.proposed_graph_json)
    if workflow.draft_version_id != draft_before or workflow.draft_revision != revision_before:
        raise RuntimeError("repair candidate moved the draft")
    if workflow.published_version_id != published_before:
        raise RuntimeError("repair candidate published the workflow")
    repair.candidate_version_id = version.id
    repair.state = "candidate"
    db.flush()
    return version


def _manifest_values(db: Session, workflow: models.Workflow, version: models.WorkflowVersion) -> tuple[dict, str]:
    resolved_graph = resolve_evidence_prompts(db, workflow.user_id, version.graph_json)
    dependencies = []
    for node in version.graph_json.get("nodes", []):
        data = node.get("data") or {}
        bindings = [data, *(ref for ref in data.get("tools", []) or [] if isinstance(ref, dict) and ref.get("kind") == "mcp")]
        for binding in bindings:
            identity, name = binding.get("credentialId"), binding.get("credentialName")
            if identity or name:
                try:
                    credential = get_user_credential(db, workflow.user_id, UUID(str(identity)) if identity else None, name)
                except ValueError:
                    credential = None
                if credential is None:
                    raise HTTPException(404, {"code": "credential_not_found"})
                dependencies.append((str(credential.id), credential.execution_generation, graph_hash(credential.mcp_tool_cache or {})))
        if data.get("kbSource") == "library":
            try:
                library = db.get(models.KnowledgeBase, UUID(str(data.get("knowledgeBaseId"))))
            except ValueError:
                library = None
            if library is None or library.user_id != workflow.user_id:
                raise HTTPException(404, {"code": "knowledge_base_not_found"})
            if library.active_revision_id:
                assert_revision_allowed(db, revision_id=library.active_revision_id, knowledge_base_id=library.id)
            dependencies.append((str(library.id), str(library.active_revision_id), library.access_generation))
    return resolved_graph, graph_hash({
        "version": str(version.id), "graph": graph_hash(version.graph_json),
        "resolved_graph": graph_hash(resolved_graph), "dependencies": dependencies,
        "knowledge": str(workflow.active_knowledge_revision_id),
        "knowledge_access": workflow.knowledge_access_generation,
    })


def _manifest(db: Session, workflow: models.Workflow, version: models.WorkflowVersion) -> models.ExecutionManifest:
    resolved_graph, content_hash = _manifest_values(db, workflow, version)
    manifest = models.ExecutionManifest(
        user_id=workflow.user_id,
        workflow_id=workflow.id,
        workflow_version_id=version.id,
        graph_hash=version.graph_hash or graph_hash(version.graph_json),
        content_hash=content_hash,
        knowledge_revision_id=workflow.active_knowledge_revision_id,
        resolved_graph_json=resolved_graph,
    )
    db.add(manifest)
    db.flush()
    return manifest


def dependencies_current(db: Session, validation: models.RunRepairValidation, workflow: models.Workflow) -> bool:
    try:
        for manifest_id in (validation.base_manifest_id, validation.candidate_manifest_id):
            manifest = db.get(models.ExecutionManifest, manifest_id)
            if manifest is None or manifest.workflow_id != workflow.id or manifest.user_id != workflow.user_id:
                return False
            version = db.get(models.WorkflowVersion, manifest.workflow_version_id)
            if version is None or version.workflow_id != workflow.id:
                return False
            if _manifest_values(db, workflow, version)[1] != manifest.content_hash:
                return False
    except (HTTPException, KnowledgeAccessDenied):
        return False
    return validation_sources_allowed(db, validation)


def _default_runner(_version: models.WorkflowVersion, _text: str) -> str:
    raise ExecutionDeferred()


def assert_manifest_sources_allowed(db: Session, *manifests: models.ExecutionManifest) -> None:
    for workflow_id, revision_id in {(m.workflow_id, m.knowledge_revision_id) for m in manifests if m is not None}:
        if revision_id is not None:
            assert_revision_allowed(db, revision_id=revision_id, workflow_id=workflow_id)


@dataclass
class EvidenceAttempt:
    evaluation_snapshot_id: UUID
    base_manifest_id: UUID
    candidate_manifest_id: UUID
    created_at: datetime
    summary_json: dict
    status: str = "pending"


def validation_sources_allowed(db: Session, validation: models.RunRepairValidation | EvidenceAttempt) -> bool:
    try:
        assert_manifest_sources_allowed(
            db, db.get(models.ExecutionManifest, validation.base_manifest_id),
            db.get(models.ExecutionManifest, validation.candidate_manifest_id),
        )
    except KnowledgeAccessDenied:
        return False
    return True


def execute_graph_text(
    version: models.WorkflowVersion, text: str, *,
    fixture: FixtureReplay | None = None, timeout_seconds: float = 20,
    session_history: list[dict] | None = None,
    model_budget: ModelValidationBudget | None = None,
) -> str:
    """Run one workflow version and return its final output.

    Repair validation uses this for both the base graph and the candidate.
    It does not publish, and it does not write a workflow run.
    """
    if _blocked_nodes(version.graph_json, fixtures=fixture is not None, allow_models=model_budget is not None):
        raise ExecutionDeferred()

    import asyncio

    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    from app.services.compiler import compile_workflow
    from app.services.executor import _resolve_node_id
    from app.services.workflow_context import WorkflowContext

    from app.db.database import SessionLocal

    db = SessionLocal()
    try:
        workflow = db.get(models.Workflow, version.workflow_id)
        user_id = str(workflow.user_id) if workflow is not None else None
    finally:
        db.close()

    async def _run() -> str:
        context = WorkflowContext.from_input(text)
        context.set_session_history(session_history)
        context_ref = context.to_dict()
        if model_budget is not None:
            context_ref["_evaluation_model_config"] = model_budget.arm_config(min(timeout_seconds, 20))
        if fixture is not None:
            context_ref["_evaluation_fixture_replay"] = fixture
        # Same bindings execute_run stamps before the first node. Without
        # them a workflow knowledge node reads an empty corpus.
        context_ref["_workflow_id"] = str(version.workflow_id)
        if user_id is not None:
            context_ref["_user_id"] = user_id
        compiled, metadata, author_lookup = compile_workflow(
            version.graph_json, context_ref=context_ref
        )
        runner = Runner(
            app_name="aegis-repair",
            node=compiled,
            session_service=InMemorySessionService(),
            auto_create_session=True,
        )
        final_output: str | None = None
        errors: set[str] = set()
        async for event in runner.run_async(
            user_id="aegis-repair-user",
            session_id=str(uuid4()),
            new_message=types.Content(parts=[types.Part(text=text)]),
        ):
            if error_code := getattr(event, "error_code", None):
                errors.add(error_code)
            output = getattr(event, "output", None)
            if output is None:
                output = getattr(event, "content", None)
            if output is None:
                continue
            node_path = getattr(getattr(event, "node_info", None), "path", None)
            node_id = _resolve_node_id(
                getattr(event, "author", None), metadata, author_lookup, node_path
            )
            rendered: str | None = None
            if hasattr(output, "parts"):
                parts = [part.text for part in output.parts if getattr(part, "text", None) is not None]
                if parts:
                    rendered = "\n".join(parts)
            elif isinstance(output, str):
                rendered = output
            if rendered is not None and node_id and metadata[node_id]["type"] == "end":
                final_output = rendered
        if final_output is not None:
            return final_output
        if errors == {WorkflowInputError.__name__}:
            raise WorkflowInputError()
        raise ExecutionDeferred()

    try:
        result = asyncio.run(asyncio.wait_for(_run(), timeout=min(timeout_seconds, 20)))
    finally:
        if model_budget is not None and model_budget.exhausted:
            raise ModelBudgetExceeded() from None
    if fixture is not None:
        fixture.require_complete()
    return result


def prepare_validation(
    db: Session,
    repair: models.RunRepair,
    *,
    expected_output: str | None,
    dataset_id: UUID | None = None,
    dataset_revision: int | None = None,
    fixture_set_id: UUID | None = None,
    budget: ExactBudget | None = None,
    history_hash: str | None = None,
    evaluator: Evaluator = "exact",
    mode: ComparisonMode = "paired",
) -> models.RunRepairValidation:
    require_current_base(db, repair)
    if repair.candidate_version_id is None:
        raise HTTPException(status_code=409, detail="Repair has no candidate")
    if db.query(models.RunRepairValidation.id).filter(
        models.RunRepairValidation.repair_id == repair.id,
        models.RunRepairValidation.status.in_(["queued", "running"]),
    ).first():
        raise HTTPException(409, {"code": "validation_active"})
    if repair.state not in {"context_ready", "proposed", "candidate", "validated"}:
        raise HTTPException(status_code=409, detail="Record consent before validation")
    run = db.get(models.WorkflowRun, repair.source_run_id) if repair.source_run_id else None
    workflow = db.get(models.Workflow, repair.workflow_id)
    base = db.get(models.WorkflowVersion, repair.base_version_id)
    candidate = db.get(models.WorkflowVersion, repair.candidate_version_id)
    if workflow is None or base is None or candidate is None or run is None:
        raise HTTPException(status_code=409, detail="Repair evidence is incomplete")
    fixture_set = get_set(
        db, fixture_set_id=fixture_set_id, workflow_id=workflow.id, user_id=repair.user_id,
    ) if fixture_set_id else None
    uses_models = any(_has_model_nodes(version.graph_json) for version in (base, candidate))
    if budget is not None and budget.max_total_cost_usd is not None and (
        uses_models or any(_blocked_nodes(version.graph_json, fixtures=fixture_set is not None) for version in (base, candidate))
    ):
        raise HTTPException(422, {"code": "cost_estimate_unavailable"})
    if uses_models and budget is None:
        budget = ExactBudget(max_total_tokens=100_000)
    snapshot, _ = freeze_exact_cases(
        db, run=run, workflow=workflow, expected_output=expected_output,
        dataset_id=dataset_id, dataset_revision=dataset_revision, fixture_set=fixture_set, budget=budget,
        history_hash=history_hash, evaluator=evaluator, mode=mode,
    )
    base_manifest = _manifest(db, workflow, base)
    candidate_manifest = _manifest(db, workflow, candidate)
    validation = models.RunRepairValidation(
        repair_id=repair.id,
        candidate_version_id=candidate.id,
        base_manifest_id=base_manifest.id,
        candidate_manifest_id=candidate_manifest.id,
        evaluation_snapshot_id=snapshot.id,
        status="queued",
        summary_json={"publishable": False, "comparison_policy": POLICY, "cases": []},
        created_at=datetime.now(timezone.utc),
    )
    db.add(validation)
    repair.state = "validated"
    db.flush()
    return validation


def prepare_release_check(
    db: Session, repair: models.RunRepair, *, dataset_id: UUID, dataset_revision: int,
) -> models.RunRepairValidation:
    workflow = db.query(models.Workflow).filter_by(id=repair.workflow_id, user_id=repair.user_id).with_for_update().first()
    if (
        workflow is None or repair.state != "adopted" or not repair.candidate_version_id
    ):
        raise HTTPException(409, {"code": "adopted_draft_required"})
    adopted = db.get(models.WorkflowVersion, repair.candidate_version_id)
    candidate = authoring_version(db, workflow)
    base = db.get(models.WorkflowVersion, workflow.published_version_id) if workflow.published_version_id else candidate
    if candidate is None or base is None or adopted is None or candidate.version_number < adopted.version_number:
        raise HTTPException(409, {"code": "release_version_unavailable"})
    binding = {
        "policy": "repair_release_exact_v1",
        "draft_revision": workflow.draft_revision,
        "published_version_id": str(workflow.published_version_id) if workflow.published_version_id else None,
        "first_release": workflow.published_version_id is None,
    }
    snapshot, _ = freeze_exact_cases(
        db, run=None, workflow=workflow, expected_output=None, dataset_id=dataset_id,
        dataset_revision=dataset_revision, purpose="release_check", release_binding=binding,
    )
    validation = models.RunRepairValidation(
        repair_id=repair.id, candidate_version_id=candidate.id,
        base_manifest_id=_manifest(db, workflow, base).id, candidate_manifest_id=_manifest(db, workflow, candidate).id,
        evaluation_snapshot_id=snapshot.id, status="queued",
        summary_json={"purpose": "release_check", "publishable": False, "cases": []},
        created_at=datetime.now(timezone.utc),
    )
    db.add(validation)
    db.flush()
    return validation


def require_release_check(
    db: Session, workflow: models.Workflow, version: models.WorkflowVersion, check_id: UUID | None,
) -> None:
    adopted = db.query(models.RunRepair.id).join(
        models.WorkflowVersion, models.WorkflowVersion.id == models.RunRepair.candidate_version_id,
    ).filter(
        models.RunRepair.workflow_id == workflow.id, models.RunRepair.adopted_at.is_not(None),
        models.WorkflowVersion.version_number <= version.version_number,
    ).first()
    if version.version_kind != "repair_candidate" and adopted is None:
        return
    check = db.get(models.RunRepairValidation, check_id) if check_id else None
    repair = db.get(models.RunRepair, check.repair_id) if check else None
    if not check or not repair or repair.workflow_id != workflow.id or repair.user_id != workflow.user_id:
        raise HTTPException(409, {"code": "release_check_required"})
    snapshot = db.get(models.EvaluationSnapshot, check.evaluation_snapshot_id)
    plan = snapshot.plan_json or {} if snapshot else {}
    binding = plan.get("release_binding", {})
    now = datetime.now(timezone.utc)
    created = check.created_at.replace(tzinfo=timezone.utc) if check.created_at.tzinfo is None else check.created_at
    if (
        repair.state != "adopted" or check.status != "passed" or check.candidate_version_id != version.id
        or workflow.draft_version_id != version.id or not snapshot or snapshot.user_id != workflow.user_id
        or plan.get("content_unavailable") or plan.get("purpose") != "release_check"
        or binding.get("policy") != "repair_release_exact_v1"
        or binding.get("draft_revision") != workflow.draft_revision or now - created > timedelta(days=1)
        or binding.get("published_version_id") != (str(workflow.published_version_id) if workflow.published_version_id else None)
        or not dependencies_current(db, check, workflow)
    ):
        raise HTTPException(409, {"code": "release_check_required"})
    dataset = db.get(models.Dataset, snapshot.dataset_id)
    if dataset is None or dataset.user_id != workflow.user_id or dataset.revision != snapshot.dataset_revision:
        raise HTTPException(409, {"code": "release_check_required"})


def execute_validation(
    db: Session, validation: models.RunRepairValidation | EvidenceAttempt, *,
    runner: ArmRunner | None = None,
    checkpoint: Callable[[str, dict], None] | None = None,
) -> models.RunRepairValidation | EvidenceAttempt:
    snapshot = db.get(models.EvaluationSnapshot, validation.evaluation_snapshot_id)
    items = db.query(models.EvaluationSnapshotItem).filter_by(snapshot_id=snapshot.id).order_by(
        models.EvaluationSnapshotItem.ordinal,
    ).all()
    manifests = {
        "base": db.get(models.ExecutionManifest, validation.base_manifest_id),
        "candidate": db.get(models.ExecutionManifest, validation.candidate_manifest_id),
    }
    # Rehydrate only the frozen graph and execution identity for each arm.
    versions = {
        arm: models.WorkflowVersion(
            id=manifest.workflow_version_id, workflow_id=manifest.workflow_id,
            graph_json=manifest.resolved_graph_json,
        ) for arm, manifest in manifests.items()
    }
    execute = runner or _default_runner
    cases = list(validation.summary_json.get("cases", []))
    plan = snapshot.plan_json
    budget = ExactBudget.model_validate(plan.get("budget", {}))
    created_at = validation.created_at
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    deadline = created_at + timedelta(seconds=budget.timeout_seconds)

    def remaining_seconds() -> float:
        remaining = (deadline - datetime.now(timezone.utc)).total_seconds()
        if remaining <= 0:
            raise TimeoutError()
        return remaining

    fixture_set = None
    if plan["fixture_set_id"] and not plan.get("content_unavailable"):
        try:
            fixture_set = get_set(
                db, fixture_set_id=UUID(plan["fixture_set_id"]), workflow_id=snapshot.workflow_id, user_id=snapshot.user_id,
            )
        except HTTPException:
            pass
    uses_models = any(_has_model_nodes(version.graph_json) for version in versions.values())
    model_budget = ModelValidationBudget(
        budget.max_total_tokens, validation.summary_json.get("budget", {}).get("reserved_tokens", 0),
    ) if uses_models and plan.get("purpose") == "repair_validation" else None

    def budget_report() -> dict:
        return {
            **budget.model_dump(),
            "reserved_tokens": model_budget.reserved if model_budget else 0,
            "consumed_tokens": None if model_budget else 0,
            "consumed_cost_usd": None if model_budget else 0,
        }

    blocked = {
        arm: _blocked_nodes(version.graph_json, fixtures=fixture_set is not None, allow_models=model_budget is not None)
        for arm, version in versions.items()
    }
    _, summary = reduce_exact_pairs(plan, cases, planned=snapshot.item_count)
    status = "incomplete"
    if plan.get("content_unavailable") or (plan["fixture_set_id"] and fixture_set is None):
        summary = {"reason": "evidence_erased", "content_unavailable": True}
    elif not validation_sources_allowed(db, validation):
        summary = {"reason": "source_revoked", "content_unavailable": True}
    elif any(blocked.values()):
        summary.update(reason="unsafe_graph", blocked_nodes=blocked)
    elif fixture_set and fixture_set.content_hash != plan["fixture_hash"]:
        summary["reason"] = "fixture_changed"
    elif plan["evaluator"] == "exact" and any(item.expected_output is None for item in items):
        summary["reason"] = "expected_output_missing"
    elif validation.summary_json.get("in_flight_case") is not None:
        summary["reason"] = "uncertain_execution"
    else:
        status = "running"
        for item in items[len(cases):]:
            if checkpoint:
                checkpoint("running", dict(summary, in_flight_case=item.ordinal, budget=budget_report()))
            first_release = plan.get("release_binding", {}).get("first_release", False)
            order = ["candidate"] if first_release else ["base", "candidate"] if item.ordinal % 2 else ["candidate", "base"]
            outputs = {"base": None} if first_release else {}
            try:
                for arm in order:
                    if checkpoint:
                        checkpoint("running", dict(summary, in_flight_case=item.ordinal, in_flight_arm=arm, budget=budget_report()))
                    assert_manifest_sources_allowed(db, *manifests.values())
                    remaining = remaining_seconds()
                    options = {"timeout_seconds": remaining} if execute is execute_graph_text else {}
                    if execute is execute_graph_text and model_budget is not None:
                        options["model_budget"] = model_budget
                    if history := (item.case_metadata_json or {}).get("session_history"):
                        options["session_history"] = deepcopy(history)
                    fixture = FixtureReplay(fixture_set.records_json, item.ordinal, item.input_text) if fixture_set else None
                    if fixture is not None:
                        options["fixture"] = fixture
                    try:
                        outputs[arm] = execute(versions[arm], item.input_text, **options)
                        if not isinstance(outputs[arm], str):
                            raise ExecutionDeferred()
                    except WorkflowInputError:
                        outputs[arm] = None
                    if fixture is not None:
                        fixture.require_complete()
                    remaining_seconds()
                    assert_manifest_sources_allowed(db, *manifests.values())
                pair = score_pair(plan, item, outputs, order)
            except KnowledgeAccessDenied:
                status, summary = "incomplete", {"reason": "source_revoked", "content_unavailable": True}
                break
            except TimeoutError:
                status, summary["reason"] = "incomplete", "timeout"
                break
            except ModelBudgetExceeded:
                status, summary["reason"] = "incomplete", "token_budget_exceeded"
                break
            except FixtureMismatch:
                status, summary["reason"] = "incomplete", "fixture_mismatch"
                break
            except ExecutionDeferred:
                status, summary["reason"] = "incomplete", "execution_deferred"
                break
            except Exception:
                status, summary["reason"] = "incomplete", "execution_failed"
                break
            cases.append(pair)
            status, summary = reduce_exact_pairs(plan, cases, planned=snapshot.item_count)
            if checkpoint:
                checkpoint("running", dict(summary, budget=budget_report()))
    if not summary.get("content_unavailable") and not any(blocked.values()):
        summary["budget"] = budget_report()
    if checkpoint:
        checkpoint(status, summary)
    else:
        validation.status = status
        validation.summary_json = summary
        db.flush()
    return validation


def freeze_experiment_evidence(
    db: Session, workflow: models.Workflow, dataset: models.Dataset, *,
    candidate_id: UUID, base_id: UUID, evaluator: Evaluator,
) -> dict:
    snapshot, _ = freeze_exact_cases(
        db, run=None, workflow=workflow, expected_output=None, evaluator=evaluator,
        dataset_id=dataset.id, dataset_revision=dataset.revision, purpose="analysis",
    )
    return {
        "snapshot_id": str(snapshot.id),
        "base_manifest_id": str(_manifest(db, workflow, db.get(models.WorkflowVersion, base_id)).id),
        "candidate_manifest_id": str(_manifest(db, workflow, db.get(models.WorkflowVersion, candidate_id)).id),
    }


def validate_repair(
    db: Session, repair: models.RunRepair, *, expected_output: str | None,
    runner: ArmRunner | None = None, dataset_id: UUID | None = None,
    dataset_revision: int | None = None,
) -> models.RunRepairValidation:
    validation = prepare_validation(
        db, repair, expected_output=expected_output, dataset_id=dataset_id,
        dataset_revision=dataset_revision,
    )
    return execute_validation(db, validation, runner=runner)


def adopt(
    db: Session,
    repair: models.RunRepair,
    *,
    expected_revision: int,
    mode: str,
) -> models.Workflow:
    if mode not in {"validated", "unvalidated"}:
        raise HTTPException(status_code=422, detail="adoption_mode must be validated or unvalidated")
    if repair.candidate_version_id is None:
        raise HTTPException(status_code=409, detail="Repair has no candidate")
    if (
        repair.state == "adopted" and repair.adoption_mode == mode
        and expected_revision == repair.base_draft_revision
    ):
        return db.get(models.Workflow, repair.workflow_id)
    require_current_base(db, repair)
    if expected_revision != repair.base_draft_revision:
        raise HTTPException(409, {"code": "base_changed"})
    workflow = db.query(models.Workflow).filter_by(id=repair.workflow_id).with_for_update().first()
    if workflow is not None:
        db.refresh(workflow)
        candidate = db.get(models.WorkflowVersion, repair.candidate_version_id)
        if candidate is None or candidate.workflow_id != workflow.id:
            raise HTTPException(409, {"code": "candidate_unavailable"})
        try:
            _manifest_values(db, workflow, candidate)
            if workflow.active_knowledge_revision_id:
                assert_revision_allowed(db, revision_id=workflow.active_knowledge_revision_id, workflow_id=workflow.id)
        except KnowledgeAccessDenied:
            raise HTTPException(409, {"code": "source_revoked"}) from None
    if mode == "validated":
        attempts = (
            db.query(models.RunRepairValidation)
            .filter(
                models.RunRepairValidation.repair_id == repair.id,
                models.RunRepairValidation.candidate_version_id == repair.candidate_version_id,
            )
            .order_by(models.RunRepairValidation.created_at.desc(), models.RunRepairValidation.id.desc())
        )
        latest = next((
            row for row in attempts
            if (snapshot := db.get(models.EvaluationSnapshot, row.evaluation_snapshot_id)) is not None
            and (snapshot.plan_json or {}).get("purpose") == "repair_validation"
            and workflow is not None and dependencies_current(db, row, workflow)
        ), None)
        if latest is None or (
            latest.status != "passed" or latest.summary_json.get("comparison_policy") != POLICY
            or latest.summary_json.get("content_unavailable")
            or db.get(models.EvaluationSnapshot, latest.evaluation_snapshot_id).plan_json.get("content_unavailable")
        ):
            raise HTTPException(status_code=409, detail="Validated adoption requires a passing comparison")
    version = db.get(models.WorkflowVersion, repair.candidate_version_id)
    if workflow is None or version is None:
        raise HTTPException(status_code=404, detail="Repair target not found")
    published = workflow.published_version_id
    try:
        adopt_draft(db, workflow, version, expected_revision=expected_revision)
    except DraftConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "DRAFT_CHANGED", "draft_revision": exc.revision},
        ) from exc
    if workflow.published_version_id != published:
        raise RuntimeError("adoption published the workflow")
    repair.state = "adopted"
    repair.adoption_mode = mode
    repair.adopted_at = datetime.now(timezone.utc)
    db.flush()
    return workflow


def public_repair(repair: models.RunRepair) -> dict:
    return {
        "id": str(repair.id),
        "workflow_id": str(repair.workflow_id),
        "source_run_id": str(repair.source_run_id) if repair.source_run_id else None,
        "state": repair.state,
        "base_version_id": str(repair.base_version_id),
        "base_draft_revision": repair.base_draft_revision,
        "candidate_version_id": str(repair.candidate_version_id) if repair.candidate_version_id else None,
        "adoption_mode": repair.adoption_mode,
        "publishable": False,
    }
