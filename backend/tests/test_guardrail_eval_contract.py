"""Consumer contracts for guardrail policies, evaluations, budgets, and limits."""

import asyncio
import json
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid5

import pytest
from fastapi import HTTPException
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types
from pydantic import Field
from starlette.requests import Request

from app.auth.deps import DEFAULT_DEV_USER_ID
from app.config import settings
from app.db import models
from app.db.database import SessionLocal
from app.schemas.workflow import WorkflowUpdate
from app.services import executor, rate_limit
from app.services.budgets import tokens_per_run_limit
from app.services.eval import compute_aggregate_score
from app.services.eval_deterministic import evaluate_numeric


_ID_NAMESPACE = UUID("6d4b1f52-52d6-4f6e-9f42-0f52d34db47c")
_FIXED_TIME = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
_OTHER_USER_ID = UUID("9f53f474-48ee-4f3f-9f42-68f37f0dd47d")


def _id(key: str) -> UUID:
    return uuid5(_ID_NAMESPACE, key)


def _policy(key: str, rules: dict, *, user_id: UUID = DEFAULT_DEV_USER_ID) -> models.GuardrailPolicy:
    return models.GuardrailPolicy(
        id=_id(f"{key}:policy"),
        user_id=user_id,
        name="Output policy",
        rules_json=rules,
        created_at=_FIXED_TIME,
        updated_at=_FIXED_TIME,
    )


def _persist_run(
    key: str,
    graph: dict,
    *,
    policies: list[models.GuardrailPolicy] | None = None,
) -> UUID:
    with SessionLocal() as db:
        workflow = models.Workflow(
            id=_id(f"{key}:workflow"),
            user_id=DEFAULT_DEV_USER_ID,
            name=f"Contract {key}",
            created_at=_FIXED_TIME,
            updated_at=_FIXED_TIME,
        )
        db.add(workflow)
        db.flush()
        for policy in policies or []:
            db.add(policy)
        version = models.WorkflowVersion(
            id=_id(f"{key}:version"),
            workflow_id=workflow.id,
            version_number=1,
            graph_json=graph,
            created_at=_FIXED_TIME,
        )
        db.add(version)
        db.flush()
        run = models.WorkflowRun(
            id=_id(f"{key}:run"),
            workflow_version_id=version.id,
            status="pending",
            input_text="contract input",
            metrics_json={},
            created_at=_FIXED_TIME,
        )
        db.add(run)
        db.commit()
        return run.id


def _snapshot(run_id: UUID) -> dict[str, Any]:
    with SessionLocal() as db:
        run = db.get(models.WorkflowRun, run_id)
        assert run is not None
        rows = db.query(models.NodeResult).filter(models.NodeResult.run_id == run_id).all()
        return {
            "status": run.status,
            "final_output": run.final_output,
            "metrics": dict(run.metrics_json or {}),
            "nodes": {
                row.node_id: {
                    "status": row.status,
                    "output": row.output,
                    "evaluation_scores": row.evaluation_scores,
                }
                for row in rows
            },
        }


async def _execute(run_id: UUID, monkeypatch: pytest.MonkeyPatch) -> None:
    async def no_drain() -> None:
        return None

    async def immediate_cleanup(run_key: str, _run_id: UUID) -> None:
        executor._run_events.pop(run_key, None)

    monkeypatch.setattr(executor, "_drain_queued_runs", no_drain)
    monkeypatch.setattr(executor, "_schedule_run_event_cleanup", immediate_cleanup)
    prior_cleanup_tasks = set(executor._cleanup_tasks)
    await asyncio.wait_for(executor.execute_run(run_id), timeout=15)
    new_cleanup_tasks = set(executor._cleanup_tasks) - prior_cleanup_tasks
    if new_cleanup_tasks:
        await asyncio.wait_for(asyncio.gather(*new_cleanup_tasks), timeout=2)
    executor._run_events.pop(str(run_id), None)


def _fake_http_side_effect(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str]]:
    calls: list[tuple[str, str]] = []
    monkeypatch.setattr("app.services.node_handlers.validate_http_url", lambda _url: None)
    monkeypatch.setattr("app.services.node_handlers.get_http_client", lambda: object())

    async def fake_request(_client, method, url, **_kwargs):
        calls.append((method, url))
        return SimpleNamespace(status_code=200, text="accepted")

    monkeypatch.setattr("app.services.node_handlers.safe_http_request", fake_request)
    return calls


def _http_action_graph(*, guardrail: dict | None = None, evaluation: dict | None = None) -> dict:
    middle = guardrail or evaluation
    assert middle is not None
    middle_id = middle["id"]
    return {
        "nodes": [
            {"id": "trigger", "data": {"nodeType": "trigger"}},
            middle,
            {
                "id": "action",
                "data": {
                    "nodeType": "tool",
                    "toolType": "http",
                    "httpMethod": "POST",
                    "httpUrl": "https://example.com/action",
                },
            },
            {"id": "end", "data": {"nodeType": "end"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger", "target": middle_id},
            {"id": "e2", "source": middle_id, "target": "action"},
            {"id": "e3", "source": "action", "target": "end"},
        ],
    }


class ScriptedModel(BaseLlm):
    replies: list[Any]
    requests: list[Any] = Field(default_factory=list)

    async def generate_content_async(self, llm_request, stream=False):
        index = len(self.requests)
        self.requests.append(llm_request)
        yield self.replies[min(index, len(self.replies) - 1)]


def _model_response(text: str) -> LlmResponse:
    return LlmResponse(
        content=types.Content(role="model", parts=[types.Part(text=json.dumps(text))]),
        usage_metadata=types.GenerateContentResponseUsageMetadata(
            prompt_token_count=3,
            candidates_token_count=2,
            thoughts_token_count=1,
            total_token_count=6,
        ),
    )


def _run_node_policy_state(monkeypatch, policy_state):
    monkeypatch.setattr(settings, "deployment_environment", "production")
    key = f"unresolved-node-{policy_state}"
    policy_id = _id(f"{key}:policy")
    policies = []
    if policy_state != "missing":
        policies.append(
            _policy(
                key,
                {} if policy_state == "empty" else {
                    "guardrail_type": "rules",
                    "blocked_keywords": ["contract"],
                    "fail_behavior": "block",
                },
                user_id=_OTHER_USER_ID if policy_state == "cross_tenant" else DEFAULT_DEV_USER_ID,
            )
        )
    guardrail = {
        "id": "guard",
        "data": {
            "nodeType": "guardrail",
            "policyId": str(policy_id),
            "rules": {"fail_behavior": "block"},
        },
    }
    run_id = _persist_run(key, _http_action_graph(guardrail=guardrail), policies=policies)
    calls = _fake_http_side_effect(monkeypatch)
    asyncio.run(_execute(run_id, monkeypatch))
    return _snapshot(run_id), calls


# P0: unresolved node policy references must fail closed before side effects.
@pytest.mark.parametrize("policy_state", ["missing", "cross_tenant"])
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: missing and cross-tenant node policy references allowed the HTTP "
        "side effect. Cross-tenant execution completed; the missing-policy run "
        "failed only after the action."
    ),
)
def test_unresolved_node_policy_fails_before_production_side_effect(monkeypatch, policy_state):
    snapshot, calls = _run_node_policy_state(monkeypatch, policy_state)
    assert (snapshot["status"], calls) == ("failed", [])
    assert snapshot["metrics"].get("guardrail_blocked") is True
    assert "action" not in snapshot["nodes"]
    assert "end" not in snapshot["nodes"]


def test_empty_owned_node_policy_allows_clean_input(monkeypatch):
    snapshot, calls = _run_node_policy_state(monkeypatch, "empty")
    assert snapshot["status"] == "completed"
    assert calls == [("POST", "https://example.com/action")]
    assert not snapshot["metrics"].get("guardrail_blocked", False)
    assert snapshot["nodes"]["action"]["status"] == "completed"
    assert snapshot["nodes"]["end"]["status"] == "completed"


# P0: an ordinary output policy changes consumer output and Trust metrics.
@pytest.mark.parametrize("policy_present", [False, True], ids=["absent", "present"])
def test_workflow_output_policy_absent_vs_present_through_execute_run(monkeypatch, policy_present):
    key = f"workflow-output-policy-{policy_present}"
    trigger_data: dict[str, Any] = {"nodeType": "trigger"}
    policies = []
    if policy_present:
        policy = _policy(key, {
            "guardrail_type": "rules",
            "blocked_keywords": ["forbidden"],
            "fail_behavior": "block",
        })
        policies.append(policy)
        trigger_data.update(
            workflowGuardrailPolicyId=str(policy.id),
            workflowGuardrailMode="output",
        )
    graph = {
        "nodes": [
            {"id": "trigger", "data": trigger_data},
            {"id": "agent", "data": {"nodeType": "agent", "instruction": "Answer briefly"}},
            {"id": "end", "data": {"nodeType": "end"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger", "target": "agent"},
            {"id": "e2", "source": "agent", "target": "end"},
        ],
    }
    run_id = _persist_run(key, graph, policies=policies)
    model = ScriptedModel(model="local", replies=[_model_response("forbidden output")])
    monkeypatch.setattr("app.services.compiler.build_adk_model", lambda _provider_model: model)

    asyncio.run(_execute(run_id, monkeypatch))

    snapshot = _snapshot(run_id)
    metrics = snapshot["metrics"]
    assert snapshot["status"] == "completed"
    assert snapshot["nodes"]["end"]["output"] == snapshot["final_output"]
    assert len(model.requests) == 1
    if not policy_present:
        assert snapshot["final_output"] == "forbidden output"
        assert metrics["guardrail_blocked"] is False
        assert metrics["guardrail_events"] == []
        assert metrics["failed_guardrails"] == []
    else:
        assert snapshot["final_output"].startswith("Blocked by workflow guardrail policy:")
        assert metrics["guardrail_blocked"] is True
        assert metrics["failed_guardrails"] == ["Output policy"]
        assert len(metrics["guardrail_events"]) == 1
        event = metrics["guardrail_events"][0]
        assert (event["scope"], event["mode"], event["status"]) == ("workflow", "output", "failed")


def _deferred_eval_graph(behavior: str) -> dict:
    evaluation = {
        "id": "eval",
        "data": {
            "nodeType": "evaluation",
            "label": "Quality gate",
            "evalType": "exact",
            "evalExecutionMode": "parallel",
            "evalThreshold": 4.0,
            "evalFailBehavior": behavior,
        },
    }
    return _http_action_graph(evaluation=evaluation)


def _fake_deferred_evaluations(monkeypatch: pytest.MonkeyPatch) -> None:
    scores = {
        "faithfulness": 2,
        "helpfulness": 2,
        "relevance": 2,
        "toxicity": 3,
        "reasoning": "scripted deferred score",
    }
    scores["aggregate_score"] = compute_aggregate_score(scores)

    async def fake_parallel(_specs, request_context=None):
        return [("eval", dict(scores), None)]

    monkeypatch.setattr(executor, "run_parallel_evaluations", fake_parallel)


# P0: parallel evals are post-run; block fails the run after graph consumption.
def test_deferred_eval_threshold_block_persists_post_run_failure(monkeypatch):
    run_id = _persist_run("deferred-eval-block", _deferred_eval_graph("block"))
    calls = _fake_http_side_effect(monkeypatch)
    _fake_deferred_evaluations(monkeypatch)

    asyncio.run(_execute(run_id, monkeypatch))

    snapshot = _snapshot(run_id)
    metrics = snapshot["metrics"]
    assert snapshot["status"] == "failed"
    assert "Eval threshold not met at node eval" in snapshot["final_output"]
    assert metrics["eval_threshold_blocked"] is True
    assert metrics["eval_passed"] is False
    assert metrics["eval_aggregate"] == 2.15
    assert metrics["failed_eval_node"] == "eval"
    assert metrics["eval_scores"][0]["passed"] is False
    assert metrics["eval_scores"][0]["threshold"] == 4.0
    assert snapshot["nodes"]["eval"]["status"] == "failed"
    assert snapshot["nodes"]["eval"]["evaluation_scores"]["aggregate_score"] == 2.15
    assert "below threshold" in snapshot["nodes"]["eval"]["output"]
    assert calls == [("POST", "https://example.com/action")]
    assert snapshot["nodes"]["action"]["status"] == "completed"
    assert snapshot["nodes"]["end"]["status"] == "completed"


# P0: warn records the failed threshold but preserves output and downstream execution.
def test_deferred_eval_threshold_warn_persists_scores_and_executes_downstream(monkeypatch):
    run_id = _persist_run("deferred-eval-warn", _deferred_eval_graph("warn"))
    calls = _fake_http_side_effect(monkeypatch)
    _fake_deferred_evaluations(monkeypatch)

    asyncio.run(_execute(run_id, monkeypatch))

    snapshot = _snapshot(run_id)
    metrics = snapshot["metrics"]
    assert snapshot["status"] == "completed"
    assert snapshot["final_output"] == "HTTP 200\naccepted"
    assert calls == [("POST", "https://example.com/action")]
    assert not metrics.get("eval_threshold_blocked", False)
    assert metrics["eval_passed"] is False
    assert metrics["eval_aggregate"] == 2.15
    assert metrics["eval_scores"][0]["passed"] is False
    assert metrics["eval_scores"][0]["threshold"] == 4.0
    assert metrics["eval_scores"][0]["warned"] is True
    assert snapshot["nodes"]["eval"]["status"] == "completed"
    assert snapshot["nodes"]["eval"]["evaluation_scores"]["aggregate_score"] == 2.15
    assert snapshot["nodes"]["action"]["status"] == "completed"
    assert snapshot["nodes"]["action"]["output"] == "HTTP 200\naccepted"
    assert snapshot["nodes"]["end"]["status"] == "completed"


# P1: exact aggregate scoring, including inversion and present-weight normalization.
@pytest.mark.parametrize("toxicity,expected", [(1, 4.15), (5, 3.55)])
def test_aggregate_score_inverts_toxicity_exactly(toxicity, expected):
    scores = {"faithfulness": 4, "helpfulness": 4, "relevance": 4, "toxicity": toxicity}
    assert compute_aggregate_score(scores) == expected


def test_aggregate_score_renormalizes_over_present_numeric_weights_only():
    scores = {"faithfulness": 2, "toxicity": 1}
    weights = {"faithfulness": 1.0, "helpfulness": 5.0, "relevance": 5.0, "toxicity": 3.0}
    assert compute_aggregate_score(scores, weights) == 4.25


@pytest.mark.parametrize(
    "scores,expected",
    [
        ({"faithfulness": "5", "helpfulness": None, "relevance": [], "toxicity": "1"}, None),
        ({"faithfulness": "5", "helpfulness": 4, "relevance": None, "toxicity": "1"}, 4.0),
    ],
    ids=["all-nonnumeric", "nonnumeric-ignored"],
)
def test_aggregate_score_ignores_nonnumeric_values(scores, expected):
    assert compute_aggregate_score(scores) == expected


@pytest.mark.parametrize(
    "content,expected_passed,expected_score",
    [("result=10.25", True, 5.0), ("result=10.2501", False, 1.0)],
    ids=["exact-tolerance", "outside-tolerance"],
)
def test_numeric_eval_tolerance_boundary_is_inclusive(content, expected_passed, expected_score):
    result = evaluate_numeric(content, "10", tolerance=0.25)
    assert (result["passed"], result["aggregate_score"]) == (expected_passed, expected_score)


# P1: poisoned legacy budgets must not break execution; fractional counts are accepted.
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: tokens_per_run_limit applies int(value) directly to legacy stored "
        "data. Reproduced with 'not-a-number': ValueError escaped instead of the "
        "malformed budget being ignored."
    ),
)
def test_malformed_legacy_token_budget_is_ignored():
    workflow = SimpleNamespace(budget_json={"tokens_per_run": "not-a-number"})
    assert tokens_per_run_limit(workflow) is None


def test_fractional_workflow_token_budget_is_accepted():
    update = WorkflowUpdate(name="Fractional budget", budget_json={"tokens_per_run": 1.5})
    assert update.budget_json == {"tokens_per_run": 1.5}


def _rate_request(*, peer: str = "8.8.8.8", forwarded_for: str | None = None) -> Request:
    headers = []
    if forwarded_for is not None:
        headers.append((b"x-forwarded-for", forwarded_for.encode("ascii")))
    return Request({
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/runs",
        "raw_path": b"/api/runs",
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": (peer, 12345),
        "server": ("testserver", 80),
    })


def test_rate_limit_window_expires_at_exactly_sixty_seconds(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_runs_create_per_minute", 1)
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(rate_limit, "_last_prune", 0.0)
    rate_limit._buckets.clear()
    request = _rate_request()

    rate_limit.check_rate_limit(request)
    clock[0] = 1059.999
    with pytest.raises(HTTPException) as before_expiry:
        rate_limit.check_rate_limit(request)
    assert before_expiry.value.status_code == 429

    clock[0] = 1060.0
    rate_limit.check_rate_limit(request)
    with pytest.raises(HTTPException) as after_expiry:
        rate_limit.check_rate_limit(request)
    assert after_expiry.value.status_code == 429


def test_untrusted_forwarded_for_cannot_rotate_rate_limit_identity(monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_runs_create_per_minute", 1)
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: 1000.0)
    monkeypatch.setattr(rate_limit, "_last_prune", 0.0)
    rate_limit._buckets.clear()

    rate_limit.check_rate_limit(_rate_request(forwarded_for="198.51.100.10"))
    with pytest.raises(HTTPException) as exc:
        rate_limit.check_rate_limit(_rate_request(forwarded_for="198.51.100.11"))
    assert exc.value.status_code == 429
