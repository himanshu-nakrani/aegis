"""P0/P1 reliability contracts for runs, retries, routing, and resume."""

from __future__ import annotations

import asyncio
import json
import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import UUID, uuid5, NAMESPACE_URL

import pytest
from fastapi.testclient import TestClient
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types
from pydantic import Field

from app.auth.deps import DEFAULT_DEV_USER_ID
from app.config import settings
from app.db import models
from app.db.database import SessionLocal
from app.main import app
from app.api import runs
from app.schemas.run import RunCreate
from app.services import executor, sub_workflow
from app.services.compiler import compile_workflow
from app.services.context_wrapper import wrap_with_context
from app.services.graph_validation import GraphValidationError, validate_workflow_graph
from app.services.guardrail_policy_plugin import GuardrailPolicyPlugin
from app.services.workflow_context import WorkflowContext
from tests.conftest import valid_graph


client = TestClient(app)
_FIXED_NOW = datetime(2026, 12, 31, tzinfo=timezone.utc)


def _id(label: str) -> UUID:
    return uuid5(NAMESPACE_URL, f"aegis-workflow-reliability:{label}")


def _transform(node_id: str, template: str = "{{last_output}}") -> dict:
    return {
        "id": node_id,
        "position": {"x": 0, "y": 0},
        "data": {"label": node_id, "nodeType": "transform", "template": template},
    }


def _linear_graph() -> dict:
    return valid_graph(
        [_transform("transform", "done:{{last_output}}")],
        entry_id="transform",
        exit_id="transform",
    )


def _seed_run(
    graph: dict,
    label: str,
    *,
    status: str = "pending",
    input_text: str = "hello",
    user_id: UUID = DEFAULT_DEV_USER_ID,
    metrics: dict | None = None,
) -> tuple[UUID, UUID, UUID]:
    workflow_id = _id(f"{label}-workflow")
    version_id = _id(f"{label}-version")
    run_id = _id(f"{label}-run")
    with SessionLocal() as db:
        workflow = models.Workflow(
            id=workflow_id,
            user_id=user_id,
            name=label,
            draft_version_id=version_id,
            created_at=_FIXED_NOW,
            updated_at=_FIXED_NOW,
        )
        db.add(workflow)
        db.add(
            models.WorkflowVersion(
                id=version_id,
                workflow_id=workflow_id,
                version_number=1,
                graph_json=graph,
                created_at=_FIXED_NOW,
            )
        )
        db.add(
            models.WorkflowRun(
                id=run_id,
                workflow_version_id=version_id,
                status=status,
                input_text=input_text,
                metrics_json=metrics,
                created_at=_FIXED_NOW,
                started_at=_FIXED_NOW if status in {"running", "awaiting_approval"} else None,
                completed_at=_FIXED_NOW if status in {"completed", "failed", "cancelled"} else None,
            )
        )
        db.commit()
    return run_id, workflow_id, version_id


@pytest.fixture(autouse=True)
def _isolate_executor_background_work(monkeypatch):
    """Keep direct execute_run calls from draining unrelated durable runs."""
    monkeypatch.setattr(settings, "run_stale_after_seconds", 10_000_000)

    async def _noop(*_args, **_kwargs):
        return None

    monkeypatch.setattr(executor, "_drain_queued_runs", _noop)
    monkeypatch.setattr(executor, "_schedule_run_event_cleanup", _noop)
    prior_event_keys = set(executor._run_events)
    yield
    for key in set(executor._run_events) - prior_event_keys:
        executor._run_events.pop(key, None)


async def _execute(run_id: UUID) -> None:
    await asyncio.wait_for(executor.execute_run(run_id), timeout=15)


def test_delete_run_persists_cancel_flags_and_rejects_repeat():
    run_id, _, _ = _seed_run(_linear_graph(), "delete-run", status="running")

    first = client.delete(f"/api/runs/{run_id}")
    assert first.status_code == 200, first.text
    assert first.json() == {"status": "cancelled", "run_id": str(run_id)}

    with SessionLocal() as db:
        row = db.get(models.WorkflowRun, run_id)
        assert row.status == "cancelled"
        assert row.completed_at is not None
        assert row.metrics_json["cancel_requested"] is True
        assert row.metrics_json["cancelled"] is True

    repeat = client.delete(f"/api/runs/{run_id}")
    assert repeat.status_code == 400
    assert repeat.json()["detail"] == "Run is already cancelled"


@pytest.mark.asyncio
async def test_cancelled_run_is_terminal_for_late_executor(monkeypatch):
    run_id, _, _ = _seed_run(
        _linear_graph(),
        "terminal-cancelled-run",
        status="cancelled",
        metrics={"cancel_requested": True, "cancelled": True},
    )
    with SessionLocal() as db:
        row = db.get(models.WorkflowRun, run_id)
        row.final_output = "stopped by operator"
        db.commit()

    async def _must_not_execute(*_args, **_kwargs):
        raise AssertionError("a terminal cancelled run was executed")

    monkeypatch.setattr(executor, "_run_workflow", _must_not_execute)
    await _execute(run_id)

    with SessionLocal() as db:
        row = db.get(models.WorkflowRun, run_id)
        assert row.status == "cancelled"
        assert row.final_output == "stopped by operator"
        assert row.metrics_json["cancel_requested"] is True
        assert db.query(models.NodeResult).filter_by(run_id=run_id).count() == 0


@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: the CancelledError branch calls schedule_run directly instead of "
        "the post-commit capacity gate. Reproduced with one occupied slot: the new "
        "row remained pending and was scheduled instead of being cancelled."
    ),
)
async def test_client_cancelled_create_rechecks_capacity_after_commit(monkeypatch):
    """The request-cancellation path must not schedule past the post-commit gate."""
    graph = _linear_graph()
    _, workflow_id, version_id = _seed_run(
        graph, "cancel-create-seed", status="completed"
    )

    monkeypatch.setattr(settings, "run_execution_mode", "inline")
    monkeypatch.setattr(settings, "max_concurrent_runs", 1)
    monkeypatch.setattr(runs, "active_run_count", lambda: 0)
    monkeypatch.setattr(executor, "active_run_count", lambda: 0)
    scheduled: list[UUID] = []
    monkeypatch.setattr(runs, "schedule_run", scheduled.append)
    monkeypatch.setattr(executor, "schedule_run", scheduled.append)

    committed = threading.Event()
    release_create = threading.Event()
    created: list[UUID] = []
    original_create = runs._create_run_record

    def _controlled_create(*args):
        row = original_create(*args)
        created.append(row.id)
        committed.set()
        if not release_create.wait(timeout=2):
            raise TimeoutError("test did not release the committed create")
        return row

    monkeypatch.setattr(runs, "_create_run_record", _controlled_create)
    payload = RunCreate(
        workflow_id=workflow_id,
        version_id=version_id,
        input_text="capacity race",
    )
    db = SessionLocal()
    task = asyncio.create_task(runs.create_run(payload, db, DEFAULT_DEV_USER_ID))
    try:
        arrived = await asyncio.wait_for(asyncio.to_thread(committed.wait, 1), timeout=2)
        assert arrived, "run creation did not commit"
        assert len(created) == 1

        # Another runner takes the only slot while this request is cancelled.
        monkeypatch.setattr(executor, "active_run_count", lambda: 1)
        task.cancel()
        release_create.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=2)
    finally:
        release_create.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        db.close()

    with SessionLocal() as db:
        row = db.get(models.WorkflowRun, created[0])
        actual = {
            "status": row.status,
            "final_output": row.final_output,
            "scheduled": [str(item) for item in scheduled],
        }
    assert actual == {
        "status": "cancelled",
        "final_output": "Exceeded the concurrent-run limit (1)",
        "scheduled": [],
    }


class _ScriptedModel(BaseLlm):
    replies: list[object]
    requests: list[object] = Field(default_factory=list)

    async def generate_content_async(self, llm_request, stream=False):
        self.requests.append(llm_request)
        reply = self.replies[min(len(self.requests) - 1, len(self.replies) - 1)]
        if isinstance(reply, Exception):
            raise reply
        yield reply


def _child_graph() -> dict:
    return valid_graph(
        [{"id": "agent", "data": {"nodeType": "agent", "instruction": "Answer briefly"}}],
        entry_id="agent",
        exit_id="agent",
    )


def _seed_child_workflow(label: str, user_id: UUID) -> UUID:
    workflow_id = _id(f"{label}-workflow")
    version_id = _id(f"{label}-version")
    with SessionLocal() as db:
        db.add(
            models.Workflow(
                id=workflow_id,
                user_id=user_id,
                name=label,
                draft_version_id=version_id,
                created_at=_FIXED_NOW,
                updated_at=_FIXED_NOW,
            )
        )
        db.add(
            models.WorkflowVersion(
                id=version_id,
                workflow_id=workflow_id,
                version_number=1,
                graph_json=_child_graph(),
                created_at=_FIXED_NOW,
            )
        )
        db.commit()
    return workflow_id


def _output_policy() -> GuardrailPolicyPlugin:
    return GuardrailPolicyPlugin(
        {
            "guardrail_type": "rules",
            "blocked_keywords": ["forbidden"],
            "fail_behavior": "block",
        },
        mode="output",
    )


def _parent_context(policy: GuardrailPolicyPlugin) -> dict:
    context = WorkflowContext.from_input("parent input").to_dict()
    context["_workflow_id"] = str(_id("parent-workflow"))
    context["_guardrail_policy_plugin"] = policy
    return context


@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: normal child execution copies the parent policy into context but "
        "does not install it on the child Runner. Reproduced with valid JSON model "
        "output: 'forbidden' returned unblocked; the tool-context control passed."
    ),
)
async def test_normal_child_workflow_inherits_parent_output_policy(monkeypatch):
    policy = _output_policy()
    user_id = _id("child-user")
    workflow_id = _seed_child_workflow("normal-child", user_id)
    model = _ScriptedModel(
        model="local-child",
        replies=[LlmResponse(content=types.Content(role="model", parts=[types.Part(text=json.dumps("forbidden"))]))],
    )
    monkeypatch.setattr("app.services.compiler.build_adk_model", lambda _pm: model)

    result = await asyncio.wait_for(
        sub_workflow.execute_sub_workflow(
            workflow_id,
            "child input",
            user_id=user_id,
            parent_context=_parent_context(policy),
            resolved_graph_json=_child_graph(),
        ),
        timeout=10,
    )

    assert "Blocked by workflow guardrail policy" in result
    assert result != "forbidden"
    assert policy.blocked is True
    assert [event["mode"] for event in policy.events] == ["output"]


@pytest.mark.asyncio
async def test_tool_context_child_workflow_inherits_parent_output_policy(monkeypatch):
    policy = _output_policy()
    user_id = _id("child-user")
    workflow_id = _seed_child_workflow("tool-context-child", user_id)
    model = _ScriptedModel(
        model="local-tool-child",
        replies=[LlmResponse(content=types.Content(role="model", parts=[types.Part(text=json.dumps("forbidden"))]))],
    )
    monkeypatch.setattr("app.services.compiler.build_adk_model", lambda _pm: model)
    invocation = SimpleNamespace(
        plugin_manager=SimpleNamespace(plugins=[policy]),
        credential_service=None,
    )

    result = await asyncio.wait_for(
        sub_workflow.execute_sub_workflow(
            workflow_id,
            "child input",
            user_id=user_id,
            parent_context=_parent_context(policy),
            tool_context=SimpleNamespace(_invocation_context=invocation),
            resolved_graph_json=_child_graph(),
        ),
        timeout=10,
    )

    assert "Blocked by workflow guardrail policy" in result
    assert result != "forbidden"
    assert policy.blocked is True
    assert [event["mode"] for event in policy.events] == ["output"]


@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: a deferred eval passthrough is checkpointed completed before the "
        "out-of-band judge runs. Reproduced resume pruned the eval: judge_calls was "
        "empty and the run completed without a score or threshold decision."
    ),
)
async def test_deferred_eval_completed_checkpoint_resume_preserves_judgment(monkeypatch):
    graph = valid_graph(
        [
            _transform("answer", "candidate answer"),
            {
                "id": "eval",
                "data": {
                    "nodeType": "evaluation",
                    "evalType": "llm",
                    "evalExecutionMode": "parallel",
                    "evalThreshold": 0.8,
                    "evalFailBehavior": "block",
                    "criteria": "Judge the candidate",
                },
            },
        ],
        [{"source": "answer", "target": "eval"}],
        entry_id="answer",
        exit_id="eval",
    )
    run_id, _, _ = _seed_run(graph, "deferred-resume", status="running")
    with SessionLocal() as db:
        # Crash after the deferred eval passthrough checkpointed its output but
        # before the out-of-band judge and threshold decision ran.
        for index, (node_id, output) in enumerate(
            (("trigger", "hello"), ("answer", "candidate answer"), ("eval", "candidate answer"))
        ):
            timestamp = _FIXED_NOW + timedelta(seconds=index)
            db.add(
                models.RunCheckpoint(
                    run_id=run_id,
                    node_id=node_id,
                    status="completed",
                    output=output,
                    context_patch={"input": {"text": "hello"}, "memory": {}},
                    created_at=timestamp,
                    updated_at=timestamp,
                )
            )
        db.add(
            models.NodeResult(
                run_id=run_id,
                node_id="eval",
                node_type="evaluation",
                node_label="eval",
                status="completed",
                output="candidate answer",
                created_at=_FIXED_NOW,
            )
        )
        db.commit()

    judge_calls: list[list[tuple[str, dict, str]]] = []

    async def _fake_judge(specs, request_context=None):
        judge_calls.append(list(specs))
        return [
            (
                node_id,
                {"helpfulness": 0.25, "aggregate_score": 0.25, "eval_type": "llm"},
                None,
            )
            for node_id, _meta, _content in specs
        ]

    monkeypatch.setattr(executor, "run_parallel_evaluations", _fake_judge)
    await _execute(run_id)

    with SessionLocal() as db:
        row = db.get(models.WorkflowRun, run_id)
        result = db.query(models.NodeResult).filter_by(run_id=run_id, node_id="eval").one()
        actual = {
            "status": row.status,
            "aggregate": (row.metrics_json or {}).get("eval_aggregate"),
            "passed": (row.metrics_json or {}).get("eval_passed"),
            "blocked": (row.metrics_json or {}).get("eval_threshold_blocked"),
            "judge_calls": [
                [(node_id, content) for node_id, _meta, content in call]
                for call in judge_calls
            ],
            "stored_score": (result.evaluation_scores or {}).get("aggregate_score"),
        }
    assert actual == {
        "status": "failed",
        "aggregate": 0.25,
        "passed": False,
        "blocked": True,
        "judge_calls": [[("eval", "candidate answer")]],
        "stored_score": 0.25,
    }


@pytest.mark.asyncio
async def test_no_llm_execute_run_persists_output_results_and_checkpoints():
    run_id, _, _ = _seed_run(_linear_graph(), "real-no-llm-persistence")
    await _execute(run_id)

    with SessionLocal() as db:
        row = db.get(models.WorkflowRun, run_id)
        results = {
            result.node_id: result
            for result in db.query(models.NodeResult).filter_by(run_id=run_id).all()
        }
        checkpoints = {
            checkpoint.node_id: checkpoint.status
            for checkpoint in db.query(models.RunCheckpoint).filter_by(run_id=run_id).all()
        }
        assert row.status == "completed"
        assert row.final_output == "done:hello"
        assert results["transform"].output == "done:hello"
        assert results["transform"].status == "completed"
        assert checkpoints["trigger"] == "completed"
        assert checkpoints["transform"] == "completed"
        assert checkpoints["end"] == "completed"


@pytest.mark.asyncio
async def test_no_llm_execute_run_trace_api_synthesizes_node_spans():
    run_id, _, _ = _seed_run(_linear_graph(), "real-no-llm-spans")
    await _execute(run_id)

    response = client.get(f"/api/runs/{run_id}/trace")
    assert response.status_code == 200, response.text
    spans = {span["node_id"]: span for span in response.json()["spans"]}
    assert spans["transform"]["kind"] == "node"
    assert spans["transform"]["status"] == "completed"
    assert spans["end"]["kind"] == "node"
    assert spans["end"]["status"] == "completed"


@pytest.mark.asyncio
async def test_wrap_with_context_transient_retry_succeeds(monkeypatch):
    attempts = 0
    delays: list[float] = []
    events: list[dict] = []

    async def _flaky(_node_input):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise ValueError("temporary")
        return "recovered"

    async def _no_delay(delay):
        delays.append(delay)

    async def _emit(event):
        events.append(event)

    monkeypatch.setattr("app.services.context_wrapper.asyncio.sleep", _no_delay)
    context = {"steps": {}, "_emit": _emit}
    wrapped = wrap_with_context(
        "flaky", _flaky, context, retries=2, retry_delay_sec=0.25
    )
    result = await wrapped(None, "input")

    assert result == "recovered"
    assert attempts == 2
    assert delays == [0.25]
    assert context["steps"]["flaky"]["output"] == "recovered"
    assert [(event["type"], event["attempt"]) for event in events] == [("node_retry", 1)]


@pytest.mark.asyncio
async def test_wrap_with_context_exhaustion_emits_each_backoff(monkeypatch):
    attempts = 0
    delays: list[float] = []
    events: list[dict] = []

    async def _always_fails(_node_input):
        nonlocal attempts
        attempts += 1
        raise ValueError("still unavailable")

    async def _no_delay(delay):
        delays.append(delay)

    async def _emit(event):
        events.append(event)

    monkeypatch.setattr("app.services.context_wrapper.asyncio.sleep", _no_delay)
    wrapped = wrap_with_context(
        "flaky",
        _always_fails,
        {"steps": {}, "_emit": _emit},
        retries=2,
        retry_delay_sec=0.1,
    )
    with pytest.raises(ValueError, match="still unavailable"):
        await wrapped(None, "input")

    assert attempts == 3
    assert delays == [0.1, 0.2]
    assert [event["attempt"] for event in events] == [1, 2]
    assert all(event["type"] == "node_retry" for event in events)
    assert all(event["error"] == "still unavailable" for event in events)


@pytest.mark.asyncio
async def test_wrap_with_context_timeout_cancels_node_work():
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def _blocked(_node_input):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    wrapped = wrap_with_context("slow", _blocked, {"steps": {}}, timeout_sec=0.01)
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(wrapped(None, "input"), timeout=1)
    assert started.is_set()
    assert cancelled.is_set()


@pytest.mark.asyncio
async def test_wrap_with_context_cancellation_interrupts_backoff(monkeypatch):
    backoff_started = asyncio.Event()
    backoff_cancelled = asyncio.Event()
    attempts = 0

    async def _always_fails(_node_input):
        nonlocal attempts
        attempts += 1
        raise ValueError("temporary")

    async def _controlled_backoff(_delay):
        backoff_started.set()
        try:
            await asyncio.Event().wait()
        finally:
            backoff_cancelled.set()

    monkeypatch.setattr("app.services.context_wrapper.asyncio.sleep", _controlled_backoff)
    wrapped = wrap_with_context(
        "flaky", _always_fails, {"steps": {}}, retries=1, retry_delay_sec=10
    )
    task = asyncio.create_task(wrapped(None, "input"))
    await asyncio.wait_for(backoff_started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=1)

    assert attempts == 1
    assert backoff_cancelled.is_set()


async def _run_compiled_graph(graph: dict, input_text: str, label: str) -> dict:
    context = WorkflowContext.from_input(input_text).to_dict()
    workflow, _metadata, _lookup = compile_workflow(graph, context_ref=context)
    runner = Runner(
        app_name="workflow-reliability-contract",
        node=workflow,
        session_service=InMemorySessionService(),
        auto_create_session=True,
    )

    async def _consume():
        async for _event in runner.run_async(
            user_id="reliability-test",
            session_id=str(_id(f"{label}-session")),
            new_message=types.Content(parts=[types.Part(text=input_text)]),
        ):
            pass

    try:
        await asyncio.wait_for(_consume(), timeout=10)
    finally:
        await runner.close()
    return context


@pytest.mark.asyncio
async def test_real_adk_switch_uses_configured_default_route():
    graph = valid_graph(
        [
            {
                "id": "switch",
                "data": {
                    "nodeType": "switch",
                    "switchValue": "{{input.text}}",
                    "switchCases": ["known"],
                    "switchDefault": "fallback",
                },
            },
            _transform("known", "known route"),
            _transform("fallback", "default route"),
            _transform("merge"),
        ],
        [
            {"source": "switch", "target": "known", "label": "known"},
            {"source": "switch", "target": "fallback", "label": "fallback"},
            {"source": "known", "target": "merge"},
            {"source": "fallback", "target": "merge"},
        ],
        entry_id="switch",
        exit_id="merge",
    )
    validate_workflow_graph(graph)

    context = await _run_compiled_graph(graph, "unknown", "switch-default")
    assert context["routes"]["switch"]["route"] == "fallback"
    assert context["steps"]["fallback"]["output"] == "default route"
    assert "known" not in context["steps"]
    assert context["steps"]["end"]["output"] == "default route"


@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: JoinNode emits a dict of predecessor outputs, but the downstream "
        "function node requires str node_input. The valid join graph failed before "
        "the following transform ran, with transform_left/transform_right dict input."
    ),
)
async def test_real_adk_explicit_join_waits_for_all_parallel_predecessors():
    graph = valid_graph(
        [
            _transform("left", "left output"),
            _transform("right", "right output"),
            {"id": "join", "data": {"nodeType": "join"}},
            _transform("after", "joined"),
        ],
        [
            {"source": "left", "target": "join"},
            {"source": "right", "target": "join"},
            {"source": "join", "target": "after"},
        ],
        entry_id="left",
        exit_id="after",
    )
    # valid_graph wires only one automatic entry; make the parallel fan-out
    # explicit so both predecessors are guaranteed to run.
    graph["edges"].append({"id": "trigger-right", "source": "trigger", "target": "right"})
    validate_workflow_graph(graph)

    context = await _run_compiled_graph(graph, "hello", "explicit-join")
    assert context["steps"]["left"]["output"] == "left output"
    assert context["steps"]["right"]["output"] == "right output"
    assert context["steps"]["after"]["output"] == "joined"
    assert "end" in context["steps"]


@pytest.mark.parametrize("field", ["retries", "retryDelaySec", "timeoutSec"])
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: _is_number accepts booleans through float(value). All three "
        "reliability fields accepted True instead of raising GraphValidationError."
    ),
)
def test_reliability_settings_reject_booleans(field):
    graph = valid_graph([_transform("transform")])
    graph["nodes"][1]["data"][field] = True
    with pytest.raises(GraphValidationError):
        validate_workflow_graph(graph)


@pytest.mark.parametrize("field", ["retries", "retryDelaySec", "timeoutSec"])
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf"), "nan", "inf"])
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: _is_number checks only float(value), accepting NaN and infinity "
        "in numeric and string form instead of rejecting non-finite reliability "
        "settings with GraphValidationError."
    ),
)
def test_reliability_settings_reject_non_finite_numbers(field, value):
    graph = valid_graph([_transform("transform")])
    graph["nodes"][1]["data"][field] = value
    with pytest.raises(GraphValidationError):
        validate_workflow_graph(graph)
