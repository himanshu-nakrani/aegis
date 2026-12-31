"""Consumer-visible API authentication, pagination, streaming, and error contracts."""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from uuid import UUID

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.convertors import IntegerConvertor, UUIDConvertor

from app.api import meta as meta_api
from app.api import runs as runs_api
from app.config import settings
from app.db import models
from app.db.database import SessionLocal
from app.db.repair_models import RunRepair
from app.main import app
from app.services.run_repair import content_hash


OWNER_ID = UUID("00000000-0000-0000-0000-000000000101")
OTHER_ID = UUID("00000000-0000-0000-0000-000000000102")
OWNER_HEADERS = {"X-Aegis-API-Key": "contract-owner"}
OTHER_HEADERS = {"X-Aegis-API-Key": "contract-other"}
VIEWER_HEADERS = {"X-Aegis-API-Key": "contract-viewer"}
FIXED_TIME = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
MUTATING_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
PUBLIC_PATHS = {"/api/knowledge/connections/google-drive/oauth/callback"}
PUBLIC_PREFIXES = ("/v1/invoke", "/v1/chat/", "/v1/webhooks/", "/mcp")

client = TestClient(app)


def _uuid(number: int) -> UUID:
    return UUID(int=number)


def _intentionally_public(path: str) -> bool:
    return path in PUBLIC_PATHS or path.startswith(PUBLIC_PREFIXES)


def _registered_routes(routes):
    for route in routes:
        original_router = getattr(route, "original_router", None)
        if original_router is not None:
            yield from _registered_routes(original_router.routes)
        else:
            yield route


def _concrete_path(route: APIRoute) -> str:
    def replace(match: re.Match) -> str:
        convertor = route.param_convertors[match.group(1)]
        if isinstance(convertor, IntegerConvertor):
            return "1"
        if isinstance(convertor, UUIDConvertor):
            return str(_uuid(999))
        return "contract-parameter"

    return re.sub(r"\{([^}]+)\}", replace, route.path)


def _mutating_route_cases() -> list[tuple[str, str]]:
    cases = []
    for route in _registered_routes(app.routes):
        if (
            not isinstance(route, APIRoute)
            or not route.path.startswith("/api/")
            or _intentionally_public(route.path)
        ):
            continue
        for method in sorted(route.methods & MUTATING_METHODS):
            cases.append((method, _concrete_path(route)))
    return cases


MUTATING_ROUTES = _mutating_route_cases()


@pytest.fixture(autouse=True)
def _account_authentication(monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "aegis_api_key", "contract-owner")
    monkeypatch.setattr(
        settings,
        "aegis_api_key_user_map",
        json.dumps(
            {
                "contract-owner": {"user_id": str(OWNER_ID), "role": "editor"},
                "contract-other": {"user_id": str(OTHER_ID), "role": "editor"},
                "contract-viewer": {"user_id": str(OWNER_ID), "role": "viewer"},
            }
        ),
    )


@pytest.mark.parametrize(
    "method,path",
    [pytest.param(method, path, id=f"{method}-{path}") for method, path in MUTATING_ROUTES],
)
def test_mutating_api_route_requires_account_authentication(method, path):
    response = client.request(method, path, json={})
    assert response.status_code == 401, (method, path, response.text)


@pytest.mark.parametrize(
    "method,path",
    [pytest.param(method, path, id=f"{method}-{path}") for method, path in MUTATING_ROUTES],
)
def test_mutating_api_route_rejects_viewer_role(method, path):
    response = client.request(method, path, json={}, headers=VIEWER_HEADERS)
    assert response.status_code == 403, (method, path, response.text)
    assert response.json() == {"detail": "Viewer keys are read-only"}


@pytest.mark.parametrize("path", ["/api/knowledge/capabilities", "/api/plugins/categories"])
def test_intentional_public_metadata_remains_public(path):
    response = client.get(path)
    assert response.status_code == 200, response.text


@pytest.mark.parametrize("path", ["/api/knowledge", "/api/plugins"])
def test_protected_metadata_control_requires_authentication(path):
    response = client.get(path)
    assert response.status_code == 401, response.text


def _seed_runs(*, owner_id: UUID, workflow_id: UUID, version_id: UUID, runs: list[dict]) -> None:
    graph = {"nodes": [], "edges": []}
    with SessionLocal() as db:
        workflow = models.Workflow(
            id=workflow_id,
            user_id=owner_id,
            name="API contract runs",
            created_at=FIXED_TIME,
            updated_at=FIXED_TIME,
            draft_version_id=version_id,
            draft_revision=0,
        )
        version = models.WorkflowVersion(
            id=version_id,
            workflow_id=workflow_id,
            version_number=1,
            graph_json=graph,
            created_at=FIXED_TIME,
        )
        db.add_all([workflow, version])
        for spec in runs:
            db.add(
                models.WorkflowRun(
                    id=spec["id"],
                    workflow_version_id=version_id,
                    status=spec.get("status", "completed"),
                    input_text=spec.get("input_text", "contract input"),
                    final_output=spec.get("final_output"),
                    metrics_json=spec.get("metrics_json", {}),
                    tags_json=spec.get("tags"),
                    created_at=spec["created_at"],
                    completed_at=spec.get("completed_at"),
                )
            )
        db.commit()


@pytest.mark.parametrize(
    "params",
    [
        pytest.param({"limit": 0}, id="limit-below-minimum"),
        pytest.param({"limit": 201}, id="limit-above-maximum"),
        pytest.param({"limit": -1}, id="limit-negative"),
        pytest.param({"offset": -1}, id="offset-negative"),
        pytest.param({"limit": "not-an-integer"}, id="limit-not-integer"),
        pytest.param({"offset": "not-an-integer"}, id="offset-not-integer"),
    ],
)
def test_run_list_rejects_invalid_limit_and_offset(params):
    response = client.get("/api/runs", params=params, headers=OWNER_HEADERS)
    assert response.status_code == 422, response.text


def test_run_list_static_offset_pages_are_deterministic():
    runs = [
        {
            "id": _uuid(1000 + index),
            "created_at": FIXED_TIME + timedelta(minutes=index),
            "input_text": f"run-{index}",
        }
        for index in range(5)
    ]
    _seed_runs(owner_id=OWNER_ID, workflow_id=_uuid(1100), version_id=_uuid(1101), runs=runs)
    expected = [str(run["id"]) for run in reversed(runs)]

    for offset, expected_page in ((0, expected[:2]), (2, expected[2:4]), (4, expected[4:])):
        first = client.get(
            "/api/runs", params={"limit": 2, "offset": offset}, headers=OWNER_HEADERS
        )
        second = client.get(
            "/api/runs", params={"limit": 2, "offset": offset}, headers=OWNER_HEADERS
        )
        assert first.status_code == 200, first.text
        assert second.status_code == 200, second.text
        assert first.json() == second.json()
        assert [item["id"] for item in first.json()] == expected_page


def test_run_list_pages_are_isolated_by_owner():
    _seed_runs(
        owner_id=OWNER_ID,
        workflow_id=_uuid(1200),
        version_id=_uuid(1201),
        runs=[{"id": _uuid(1202), "created_at": FIXED_TIME, "input_text": "owner private"}],
    )
    _seed_runs(
        owner_id=OTHER_ID,
        workflow_id=_uuid(1210),
        version_id=_uuid(1211),
        runs=[{"id": _uuid(1212), "created_at": FIXED_TIME, "input_text": "other private"}],
    )

    owner_response = client.get("/api/runs", headers=OWNER_HEADERS)
    other_response = client.get("/api/runs", headers=OTHER_HEADERS)
    assert owner_response.status_code == 200, owner_response.text
    assert other_response.status_code == 200, other_response.text
    assert [item["id"] for item in owner_response.json()] == [str(_uuid(1202))]
    assert [item["id"] for item in other_response.json()] == [str(_uuid(1212))]
    assert owner_response.json()[0]["input_text"] == "owner private"
    assert other_response.json()[0]["input_text"] == "other private"


@pytest.mark.parametrize(
    "tag,decoy",
    [
        pytest.param("%", "plain", id="percent"),
        pytest.param("_", "x", id="underscore"),
        pytest.param('"', "plain", id="double-quote"),
        pytest.param("タグ-🔒", "plain", id="unicode"),
    ],
)
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: SQLite tag filtering casts JSON to text and uses an unescaped LIKE "
        "pattern instead of literal JSON-member matching. Reproduced: % and _ "
        "returned the decoy run, while exact double-quote and Unicode tags returned "
        "no rows."
    ),
)
def test_sqlite_run_tag_filter_treats_special_characters_literally(tag, decoy):
    exact_id = _uuid(1300)
    _seed_runs(
        owner_id=OWNER_ID,
        workflow_id=_uuid(1301),
        version_id=_uuid(1302),
        runs=[
            {"id": exact_id, "created_at": FIXED_TIME, "tags": [tag]},
            {
                "id": _uuid(1303),
                "created_at": FIXED_TIME + timedelta(minutes=1),
                "tags": [decoy],
            },
        ],
    )

    response = client.get("/api/runs", params={"tag": tag}, headers=OWNER_HEADERS)
    assert response.status_code == 200, response.text
    assert [item["id"] for item in response.json()] == [str(exact_id)]
    assert response.json()[0]["tags"] == [tag]


@pytest.mark.parametrize("status", ["running", "completed"])
def test_non_owner_run_stream_returns_404_without_opening_stream(status, monkeypatch):
    run_id = _uuid(1400)
    _seed_runs(
        owner_id=OWNER_ID,
        workflow_id=_uuid(1401),
        version_id=_uuid(1402),
        runs=[
            {
                "id": run_id,
                "created_at": FIXED_TIME,
                "status": status,
                "completed_at": FIXED_TIME if status == "completed" else None,
                "final_output": "owner-only output" if status == "completed" else None,
            }
        ],
    )

    def stream_must_not_open(*_args, **_kwargs):
        raise AssertionError("A non-owner request reached the run event stream")

    monkeypatch.setattr(runs_api, "stream_run_events", stream_must_not_open)
    response = client.get(f"/api/runs/{run_id}/stream", headers=OTHER_HEADERS)
    assert response.status_code == 404, response.text
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == {"detail": "Run not found"}
    assert "owner-only output" not in response.text


@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: list_repairs applies LIMIT before filtering by the cursor. "
        "Reproduced with seven rows and limit=3: page sizes were [3, 1] instead "
        "of [3, 3, 1], so later repairs were unreachable."
    ),
)
def test_run_repair_cursor_traverses_all_rows_over_three_pages():
    graph = {"nodes": [], "edges": []}
    workflow_id = _uuid(1500)
    version_id = _uuid(1501)
    repairs = [
        RunRepair(
            id=_uuid(1510 + index),
            user_id=OWNER_ID,
            workflow_id=workflow_id,
            source_run_id=None,
            source_summary_json={},
            base_version_id=version_id,
            base_graph_hash=content_hash(graph),
            base_draft_revision=0,
            revision=1,
            state="context_required",
            created_at=FIXED_TIME + timedelta(minutes=index),
            updated_at=FIXED_TIME + timedelta(minutes=index),
            expires_at=FIXED_TIME + timedelta(days=30),
        )
        for index in range(7)
    ]
    with SessionLocal() as db:
        db.add_all(
            [
                models.Workflow(
                    id=workflow_id,
                    user_id=OWNER_ID,
                    name="Repair pagination",
                    created_at=FIXED_TIME,
                    updated_at=FIXED_TIME,
                    draft_version_id=version_id,
                    draft_revision=0,
                ),
                models.WorkflowVersion(
                    id=version_id,
                    workflow_id=workflow_id,
                    version_number=1,
                    graph_json=graph,
                    created_at=FIXED_TIME,
                ),
            ]
        )
        db.flush()
        db.add_all(repairs)
        db.commit()

    expected = [str(_uuid(1510 + index)) for index in reversed(range(len(repairs)))]
    seen = []
    page_sizes = []
    cursor = None
    for _page_number in range(4):
        params = {"limit": 3}
        if cursor is not None:
            params["cursor"] = cursor
        response = client.get("/api/run-repairs", params=params, headers=OWNER_HEADERS)
        assert response.status_code == 200, response.text
        body = response.json()
        page = [item["id"] for item in body["items"]]
        seen.extend(page)
        page_sizes.append(len(page))
        cursor = body["next_cursor"]
        if cursor is None:
            break

    assert page_sizes == [3, 3, 1]
    assert seen == expected
    assert len(seen) == len(set(seen))


def test_generic_500_envelope_does_not_leak_exception_canary(monkeypatch):
    canary = "CANARY-generic-500-7f3ab781"

    def explode(*_args, **_kwargs):
        raise RuntimeError(canary)

    monkeypatch.setattr(meta_api, "get_online_eval_sample_rate", explode)
    no_raise_client = TestClient(app, raise_server_exceptions=False)
    try:
        response = no_raise_client.get("/api/meta/ops-config", headers=OWNER_HEADERS)
    finally:
        no_raise_client.close()
    assert response.status_code == 500
    assert response.json() == {"detail": "Internal server error"}
    assert canary not in response.text


def test_request_validation_envelope_serializes_real_validator_context():
    workflow_id = _uuid(1600)
    _seed_runs(
        owner_id=OWNER_ID,
        workflow_id=workflow_id,
        version_id=_uuid(1601),
        runs=[],
    )

    response = client.patch(
        f"/api/workflows/{workflow_id}",
        json={"budget_json": {"tokens_per_run": "not-a-number"}},
        headers=OWNER_HEADERS,
    )

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert isinstance(detail, list) and len(detail) == 1
    assert detail[0]["type"] == "value_error"
    assert "must be a number" in detail[0]["ctx"]["error"]
    assert detail[0]["input"] == {"tokens_per_run": "not-a-number"}
