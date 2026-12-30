"""Publishing after an adopted repair, through the API and the real graph runner.

Model steps call a local HTTP server through the real Gemini client, because CI
has no provider key.
"""

import json
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import UUID

import pytest

from app.db import models
from app.db.database import SessionLocal
from tests.conftest import valid_graph
from tests.test_run_repair import _candidate, _edge, _failed_run, _graph, _node, client


def _dataset(workflow_id, *cases):
    dataset = client.post("/api/datasets", json={"workflow_id": workflow_id, "name": "Held out"}).json()
    for text, expected in cases:
        assert client.post(f"/api/datasets/{dataset['id']}/items", json={
            "input_text": text, "expected_output": expected,
        }).status_code == 201
    return {"dataset_id": dataset["id"], "dataset_revision": len(cases)}


def _adopted(graph, changed, *, publish_base=False):
    workflow_id, run_id = _failed_run(graph)
    if publish_base:
        base = client.get(f"/api/workflows/{workflow_id}").json()["draft_version"]["id"]
        assert _publish(workflow_id, base).status_code == 200
    root = "/api/run-repairs/" + _candidate(workflow_id, run_id, changed)
    adopted = client.post(f"{root}/adopt", json={
        "expected_draft_revision": 1, "adoption_mode": "unvalidated", "acknowledge_unvalidated": True,
    })
    assert adopted.status_code == 200, adopted.text
    return workflow_id, root, adopted.json()["candidate_version_id"]


def _publish(workflow_id, version_id, check_id=None):
    return client.post(f"/api/workflows/{workflow_id}/publish", json={
        "version_id": version_id, **({"release_check_id": check_id} if check_id else {}),
    })


def _check(root, dataset, **options):
    response = client.post(f"{root}/release-checks", json={**dataset, **options})
    assert response.status_code == 201, response.text
    return response.json()


def _save(workflow_id, graph):
    response = client.post(f"/api/workflows/{workflow_id}/versions", json={"graph_json": graph})
    assert response.status_code == 200, response.text
    return response.json()["id"]


def _status(workflow_id, version_id):
    response = client.get(f"/api/workflows/{workflow_id}/release-status", params={"version_id": version_id})
    assert response.status_code == 200, response.text
    return response.json()


def _refused(response, reason):
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == {"code": "release_check_required", "reason": reason}


def _model_graph(kind):
    if kind == "agent":
        return valid_graph([_node("model", "agent", instruction="original")])
    labels = {"router": "routes", "classifier": "categories"}[kind]
    return valid_graph(
        [_node("model", kind, **{labels: ["before", "after"]}),
         _node("wrong", "transform", template="wrong"), _node("fixed", "transform", template="fixed")],
        [_edge("before", "model", "wrong", "before"), _edge("after", "model", "fixed", "after"),
         _edge("wrong-end", "wrong", "end")],
    )


@pytest.fixture
def gemini(monkeypatch):
    """A local Gemini endpoint that answers correctly only when the instruction contains the repair."""
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            fixed = "repaired" in json.dumps(body["systemInstruction"])
            text = "fixed" if fixed else "wrong"
            if "responseMimeType" in body["generationConfig"]:
                text = json.dumps({"route": "after" if fixed else "before", "reasoning": "stub"})
            payload = json.dumps({"candidates": [{"content": {"role": "model", "parts": [{"text": text}]}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("GOOGLE_GEMINI_BASE_URL", f"http://127.0.0.1:{server.server_port}")
    yield requests
    server.shutdown()
    server.server_close()


@pytest.mark.parametrize("kind", ["agent", "router", "classifier"])
def test_model_workflow_is_checked_within_a_budget_and_published(gemini, kind):
    graph = _model_graph(kind)
    changed = deepcopy(graph)
    changed["nodes"][1]["data"]["instruction"] = "repaired"
    workflow_id, root, version_id = _adopted(graph, changed, publish_base=True)
    dataset = _dataset(workflow_id, ("one", "fixed"), ("two", "fixed"))

    check = _check(root, dataset)
    assert check["status"] == "passed", check
    assert len(gemini) == 4
    assert all(0 < body["generationConfig"]["maxOutputTokens"] <= 2048 for body in gemini)
    budget = check["summary"]["budget"]
    assert 0 < budget["reserved_tokens"] <= budget["max_total_tokens"] == 100_000

    gemini.clear()
    limited = _check(root, dataset, budget={"max_total_tokens": 1})
    assert (limited["status"], limited["summary"]["reason"]) == ("incomplete", "token_budget_exceeded")
    assert gemini == []
    _refused(_publish(workflow_id, version_id, limited["id"]), "check_not_passed")

    assert _publish(workflow_id, version_id, check["id"]).status_code == 200


def test_failed_model_check_cannot_publish(gemini):
    changed = _model_graph("agent")
    changed["nodes"][1]["data"]["instruction"] = "still broken"
    workflow_id, root, version_id = _adopted(_model_graph("agent"), changed)
    check = _check(root, _dataset(workflow_id, ("one", "fixed"), ("two", "fixed")))
    assert check["status"] == "failed", check
    _refused(_publish(workflow_id, version_id, check["id"]), "check_not_passed")
    assert _status(workflow_id, version_id)["passing_check_id"] is None


def test_edit_after_adoption_is_checked_and_published_as_the_current_draft():
    workflow_id, root, adopted_id = _adopted(_graph("Live"), _graph("Fixed"))
    dataset = _dataset(workflow_id, ("3+3", "6.0"), ("5+5", "10.0"))
    old = _check(root, dataset)
    assert _status(workflow_id, adopted_id)["passing_check_id"] == old["id"]

    edited_id = _save(workflow_id, _graph("Edited later"))
    release = client.get(root).json()["release"]
    assert (release["version_id"], release["version_number"]) == (edited_id, 3)
    assert release["latest_check_problem"] == "draft_changed" and release["passing_check_id"] is None
    status = _status(workflow_id, edited_id)
    assert status["required"] and status["is_current_draft"] and status["repair_id"] == root.rsplit("/", 1)[1]
    _refused(_publish(workflow_id, edited_id), "check_missing")
    _refused(_publish(workflow_id, edited_id, old["id"]), "draft_changed")
    _refused(_publish(workflow_id, adopted_id, old["id"]), "draft_changed")
    superseded = _status(workflow_id, adopted_id)
    assert not superseded["is_current_draft"] and superseded["passing_check_id"] is None

    new = _check(root, dataset)
    assert (new["candidate_version_id"], new["candidate_version_number"]) == (edited_id, 3)
    assert _status(workflow_id, edited_id)["passing_check_id"] == new["id"]
    with SessionLocal() as db:
        row = db.get(models.RunRepairValidation, UUID(new["id"]))
        row.created_at = datetime.now(timezone.utc) - timedelta(days=2)
        db.commit()
    _refused(_publish(workflow_id, edited_id, new["id"]), "check_expired")
    assert _status(workflow_id, edited_id)["passing_check_id"] is None

    latest = _check(root, dataset)
    assert _publish(workflow_id, edited_id, latest["id"]).status_code == 200
    assert client.get(root).json()["release"]["is_published"]


def test_release_status_routes_each_version_to_its_next_step():
    workflow_id, run_id = _failed_run()
    base_id = client.get(f"/api/workflows/{workflow_id}").json()["draft_version"]["id"]
    assert _status(workflow_id, base_id)["required"] is False
    repair_id = _candidate(workflow_id, run_id)
    candidate_id = client.get(f"/api/run-repairs/{repair_id}").json()["candidate_version_id"]
    status = _status(workflow_id, candidate_id)
    assert status["required"] and status["repair_id"] == repair_id and not status["repair_adopted"]
    other_id, _ = _failed_run()
    assert client.get(
        f"/api/workflows/{other_id}/release-status", params={"version_id": base_id},
    ).status_code == 404


def _answer(call, **response):
    return {key: value for key, value in call.items() if key not in {"request", "input"}} | call["request"] | response


def test_recorded_responses_let_a_changed_slack_message_be_checked_and_published(monkeypatch):
    def no_live_call(*_args, **_kwargs):
        pytest.fail("Live credential or network client accessed")

    for name in ("_load_credential", "get_http_client", "run_slack_integration"):
        monkeypatch.setattr(f"app.services.node_handlers.{name}", no_live_call)
    graph = valid_graph([_node("chat", "integration", integrationType="slack", integrationMessage="Old {{input.text}}")])
    changed = deepcopy(graph)
    changed["nodes"][1]["data"]["label"] = "Fixed"
    workflow_id, root, _ = _adopted(graph, changed, publish_base=True)
    changed["nodes"][1]["data"]["integrationMessage"] = "New {{input.text}}"
    version_id = _save(workflow_id, changed)
    dataset = _dataset(workflow_id, ("one", "Slack 200"), ("two", "Slack 200"))

    release = client.get(root).json()["release"]
    assert release["blocked_steps"] == []
    assert release["recorded_steps"] == [{"node_id": "chat", "label": "Fixed", "node_type": "integration"}]
    unanswered = _check(root, dataset)
    assert unanswered["summary"]["reason"] == "unsafe_graph"
    assert {step["reason"] for step in unanswered["summary"]["blocked_steps"]} == {"needs_recording"}
    _refused(_publish(workflow_id, version_id, unanswered["id"]), "check_not_passed")

    captured = client.post(f"{root}/fixture-requests", json={"purpose": "release_check", **dataset})
    assert captured.status_code == 200, captured.text
    calls = captured.json()["calls"]
    assert [(call["case_ordinal"], call["arm"], call["request"]["message"]) for call in calls] == [
        (ordinal, arm, f"{word} {calls[2 * ordinal - 2]['input']}")
        for ordinal in (1, 2) for arm, word in (("base", "Old"), ("candidate", "New"))
    ]

    def record(status, rows=calls):
        response = client.post(f"/api/workflows/{workflow_id}/evaluation-fixture-sets", json={
            "records": [_answer(call, response_status=status) for call in rows],
        })
        assert response.status_code == 201, response.text
        return response.json()["id"]

    wrong = _check(root, dataset, fixture_set_id=record(500))
    assert wrong["status"] == "failed", wrong
    _refused(_publish(workflow_id, version_id, wrong["id"]), "check_not_passed")
    tampered = deepcopy(calls)
    tampered[1]["request"]["message"] = "Something else"
    mismatch = _check(root, dataset, fixture_set_id=record(200, tampered))
    assert (mismatch["status"], mismatch["summary"]["reason"]) == ("incomplete", "fixture_mismatch")
    assert mismatch["summary"]["fixture_mismatch"] == {"case_ordinal": 1, "arm": "candidate", "node_id": "chat"}

    check = _check(root, dataset, fixture_set_id=record(200))
    assert check["status"] == "passed", check
    assert _publish(workflow_id, version_id, check["id"]).status_code == 200


def test_capture_uses_answers_to_reach_later_requests_and_stores_nothing():
    graph = valid_graph([
        _node("fetch", "tool", toolType="http", httpUrl="https://example.invalid/", httpMethod="GET"),
        _node("field", "set_fields", setFields={"seen": "{{last_output}}"}),
        _node("approve", "human_approval"),
    ], [_edge("e1", "fetch", "field"), _edge("e2", "field", "approve")])
    changed = deepcopy(graph)
    changed["nodes"][1]["data"]["label"] = "Fixed"
    workflow_id, root, _ = _adopted(graph, changed)
    body = {"purpose": "release_check", **_dataset(workflow_id, ("one", "x"), ("two", "x"))}
    with SessionLocal() as db:
        before = db.query(models.EvaluationFixtureSet).count(), db.query(models.EvaluationSnapshot).count()
    calls = client.post(f"{root}/fixture-requests", json=body).json()["calls"]
    assert [call["tool"] for call in calls] == ["http", "human_approval"] * 2
    answers = [
        _answer(call, response_status=200, response_body="from user") for call in calls if call["tool"] == "http"
    ]
    refreshed = client.post(f"{root}/fixture-requests", json={**body, "records": answers}).json()["calls"]
    assert "from user" not in calls[1]["request"]["review"]
    assert "from user" in refreshed[1]["request"]["review"]
    # An answer must not carry over to a request it was not given for.
    stale = [*answers, _answer(calls[1], approved=False)]
    unfinished = client.post(f"{root}/fixture-requests", json={**body, "records": stale}).json()["unfinished"]
    assert unfinished == []
    with SessionLocal() as db:
        assert before == (db.query(models.EvaluationFixtureSet).count(), db.query(models.EvaluationSnapshot).count())


def test_unreached_slack_step_is_checked_with_an_empty_recording():
    def graph(label):
        return valid_graph(
            [_node("route", "if", label=label, ifCondition={"left": "{{input.text}}", "operator": "contains", "right": "urgent"}),
             _node("chat", "integration", integrationType="slack"), _node("skip", "transform", template="skipped")],
            [_edge("yes", "route", "chat", "true"), _edge("no", "route", "skip", "false"), _edge("chat-end", "chat", "end")],
        )

    workflow_id, root, version_id = _adopted(graph("Live"), graph("Fixed"), publish_base=True)
    fixtures_url = f"/api/workflows/{workflow_id}/evaluation-fixture-sets"
    empty = client.post(fixtures_url, json={"records": []}).json()["id"]
    reached = _dataset(workflow_id, ("urgent", "Slack 200"), ("calm", "skipped"))
    refused = _check(root, reached, fixture_set_id=empty)
    assert (refused["status"], refused["summary"]["reason"]) == ("incomplete", "fixture_mismatch")
    dataset = _dataset(workflow_id, ("calm", "skipped"), ("quiet", "skipped"))
    captured = client.post(f"{root}/fixture-requests", json={"purpose": "release_check", **dataset}).json()
    assert captured == {"calls": [], "unfinished": [], "stopped": None}
    check = _check(root, dataset, fixture_set_id=empty)
    assert check["status"] == "passed", check
    assert _publish(workflow_id, version_id, check["id"]).status_code == 200


@pytest.mark.parametrize("data, reason", [
    ({"nodeType": "code", "code": "return 1"}, "unsupported_step"),
    ({"nodeType": "agent", "model": "gemini-2.5-pro"}, "unsupported_model"),
    ({"nodeType": "agent", "provider": "openai", "model": "gpt-4o"}, "unsupported_model"),
    ({"nodeType": "memory_store"}, "persistent_memory"),
])
def test_refused_steps_are_named_with_guidance_and_stay_unpublishable(data, reason):
    graph = _graph("Live")
    changed = _graph("Fixed")
    workflow_id, root, _ = _adopted(graph, changed, publish_base=True)
    changed["nodes"] = [
        {**node, "data": {"label": "Blocked step", **data}} if node["id"] == "n1" else node for node in changed["nodes"]
    ]
    version_id = _save(workflow_id, changed)
    dataset = _dataset(workflow_id, ("3+3", "6.0"), ("5+5", "10.0"))
    [step] = client.get(root).json()["release"]["blocked_steps"]
    assert (step["arm"], step["version_number"], step["label"], step["reason"]) == ("candidate", 3, "Blocked step", reason)
    assert step["message"]
    check = _check(root, dataset)
    assert (check["status"], check["summary"]["reason"]) == ("incomplete", "unsafe_graph")
    assert check["summary"]["blocked_steps"] == [step]
    captured = client.post(f"{root}/fixture-requests", json={"purpose": "release_check", **dataset})
    assert captured.status_code == 409 and captured.json()["detail"]["code"] == "unsafe_graph"
    _refused(_publish(workflow_id, version_id, check["id"]), "check_not_passed")
