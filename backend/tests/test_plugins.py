"""Community package validation, ownership, installation and adapter rendering."""

from __future__ import annotations

import json
from copy import deepcopy
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.plugins import router
from app.config import settings
from app.db import models  # noqa: F401
from app.db import marketplace_models  # noqa: F401
from app.db.database import SessionLocal
from app.services.plugin_marketplace import PluginError, resolve_plugin_graph
from app.auth.deps import DEFAULT_DEV_USER_ID, get_current_user_id


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as test_client:
        yield test_client

def manifest(**changes):
    value = {
        "schema_version": 1,
        "slug": "acme-connector",
        "name": "Acme connector",
        "version": "1.0.0",
        "description": "A declarative public HTTP connector",
        "publisher": {"name": "Acme", "verified": False},
        "category": "tools",
        "license": "MIT",
        "categories": ["http"],
        "configuration": [
            {
                "key": "region",
                "label": "Region",
                "type": "string",
                "required": True,
                "default": "global",
            }
        ],
        "nodes": [
            {
                "key": "fetch",
                "display_name": "Fetch records",
                "description": "Fetch records",
                "category": "tools",
                "adapter_type": "tool",
                "action": {
                    "kind": "http",
                    "method": "POST",
                    "url": "https://api.example.com/records?region={{plugin.config.region}}",
                    "headers": {"Accept": "application/json"},
                    "body": '{"input":{{input}}}',
                },
            }
        ],
    }
    value.update(changes)
    return value


def create_and_publish(client, **changes):
    created = client.post("/api/plugins/drafts", json={"manifest": manifest(**changes)})
    assert created.status_code == 201, created.text
    plugin_id = created.json()["id"]
    response = client.post(f"/api/plugins/drafts/{plugin_id}/publish")
    assert response.status_code == 200, response.text
    return response.json()


def test_manifest_rejects_code_credentials_and_unbounded_surfaces(client):
    attempts = []
    arbitrary_code = manifest(
        nodes=[
            {
                "key": "execute",
                "display_name": "Execute",
                "description": "Not declarative",
                "adapter_type": "code",
                "config_template": {"code": "import os"},
            }
        ]
    )
    attempts.append(arbitrary_code)
    credential = deepcopy(manifest())
    credential["nodes"][0]["action"]["headers"]["Authorization"] = "Bearer secret"
    attempts.append(credential)
    executable_config = deepcopy(manifest())
    executable_config["nodes"][0]["config_template"] = {"code": "import os"}
    attempts.append(executable_config)
    secret_config = deepcopy(manifest())
    secret_config["configuration"].append({
        "key": "api_token", "label": "Token", "type": "string", "required": True,
    })
    attempts.append(secret_config)
    malformed_expression = deepcopy(manifest())
    malformed_expression["nodes"][0]["action"]["url"] = "https://api.example.com/{{settings.host}}"
    attempts.append(malformed_expression)
    for raw in attempts:
        response = client.post("/api/plugins/drafts", json={"manifest": raw})
        assert response.status_code == 400, response.text
        assert response.json()["detail"].startswith("Invalid plugin manifest")


def test_validates_example_graph_server_side(client):
    raw = manifest(
        example_graph={
            "nodes": [
                {"id": "trigger", "data": {"nodeType": "trigger", "label": "Trigger"}},
                {"id": "end", "data": {"nodeType": "end", "label": "End"}},
            ],
            "edges": [{"source": "missing", "target": "end"}],
        }
    )
    response = client.post("/api/plugins/drafts", json={"manifest": raw})
    assert response.status_code == 400
    assert "example_graph" in response.json()["detail"]


def test_publish_install_search_configuration_and_uninstall(client):
    detail = create_and_publish(client)
    assert detail["manifest_hash"] and len(detail["manifest_hash"]) == 64
    assert detail["releases"][0]["version"] == "1.0.0"
    found = client.get("/api/plugins", params={"search": "records", "category": "tools"})
    assert found.status_code == 200
    assert [row["id"] for row in found.json()] == [detail["id"]]
    assert client.get("/api/plugins", params={"category": "data"}).json() == []

    missing = client.post(f"/api/plugins/{detail['id']}/install", json={"configuration": {"region": ""}})
    assert missing.status_code == 400
    unknown = client.post(f"/api/plugins/{detail['id']}/install", json={"configuration": {"password": "nope"}})
    assert unknown.status_code == 400
    response = client.post(
        f"/api/plugins/{detail['id']}/install",
        json={"configuration": {"region": "eu"}},
    )
    assert response.status_code == 201, response.text
    installation = response.json()
    assert installation["enabled"] is True
    assert installation["configuration"] == {"region": "eu"}
    assert installation["provenance"]["verified"] is False
    assert installation["provenance"]["manifest_hash"] == detail["manifest_hash"]
    assert installation["nodes"][0]["type"] == "plugin:acme-connector:fetch"
    assert installation["nodes"][0]["adapter_type"] == "tool"
    assert installation["nodes"][0]["default_data"]["httpMethod"] == "POST"
    assert client.post(f"/api/plugins/{detail['id']}/install", json={}).status_code == 409

    updated = client.patch(
        f"/api/plugins/installations/{installation['id']}",
        json={"enabled": False, "configuration": {"region": "us"}},
    )
    assert updated.status_code == 200
    assert updated.json()["enabled"] is False
    assert updated.json()["configuration"]["region"] == "us"
    assert client.get("/api/plugins/installed").json()[0]["update_available"] is False

    release = client.get(f"/api/plugins/releases/{installation['release_id']}")
    assert release.status_code == 200
    assert release.json()["manifest"]["configuration"][0]["key"] == "region"

    deleted = client.delete(f"/api/plugins/installations/{installation['id']}")
    assert deleted.status_code == 204
    assert client.get("/api/plugins/installed").json() == []
    assert client.get("/api/plugins").json()[0]["install_count"] == 0


def test_published_release_immutable_upgrade_and_delete_guard(client):
    first = create_and_publish(client)
    plugin_id = first["id"]
    installation = client.post(f"/api/plugins/{plugin_id}/install", json={}).json()
    changed = manifest(description="A different immutable payload")
    assert client.put(f"/api/plugins/drafts/{plugin_id}", json={"manifest": changed}).status_code == 200
    conflict = client.post(f"/api/plugins/drafts/{plugin_id}/publish")
    assert conflict.status_code == 409
    assert "increment" in conflict.json()["detail"]

    second = manifest(version="1.1.0")
    assert client.put(f"/api/plugins/drafts/{plugin_id}", json={"manifest": second}).status_code == 200
    published = client.post(f"/api/plugins/drafts/{plugin_id}/publish")
    assert published.status_code == 200
    assert len(published.json()["releases"]) == 2
    installed = client.get("/api/plugins/installed").json()[0]
    assert installed["version"] == "1.0.0"
    assert installed["update_available"] is True
    upgraded = client.post(f"/api/plugins/installations/{installation['id']}/upgrade", json={})
    assert upgraded.status_code == 200
    assert upgraded.json()["version"] == "1.1.0"
    assert client.delete(f"/api/plugins/drafts/{plugin_id}").status_code == 409


def test_ownership_is_enforced_for_drafts_and_installations(client, monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "aegis_api_key", "owner")
    monkeypatch.setattr(settings, "aegis_api_key_user_map", json.dumps({
        "other": {"user_id": str(uuid4()), "role": "editor"},
    }))
    owner = {"X-Aegis-API-Key": "owner"}
    other = {"X-Aegis-API-Key": "other"}
    created = client.post("/api/plugins/drafts", json={"manifest": manifest()}, headers=owner)
    assert created.status_code == 201
    plugin_id = created.json()["id"]
    assert client.get(f"/api/plugins/drafts/{plugin_id}", headers=other).status_code == 404
    assert client.put(f"/api/plugins/drafts/{plugin_id}", json={"manifest": manifest()}, headers=other).status_code == 404
    assert client.post(f"/api/plugins/drafts/{plugin_id}/publish", headers=other).status_code == 404
    assert client.post(f"/api/plugins/drafts/{plugin_id}/publish", headers=owner).status_code == 200
    installed = client.post(f"/api/plugins/{plugin_id}/install", json={}, headers=owner).json()
    assert client.patch(
        f"/api/plugins/installations/{installed['id']}", json={"enabled": False}, headers=other
    ).status_code == 404
    assert client.delete(
        f"/api/plugins/installations/{installed['id']}", headers=other
    ).status_code == 404
    assert client.get(f"/api/plugins/releases/{installed['release_id']}", headers=other).status_code == 404
    assert client.get(f"/api/plugins/{plugin_id}", headers=other).status_code == 200


def test_graphql_and_existing_adapter_render_to_bounded_runtime(client):
    graphql = manifest(
        nodes=[
            {
                "key": "query",
                "display_name": "GraphQL query",
                "description": "GraphQL action",
                "adapter_type": "tool",
                "action": {
                    "kind": "graphql",
                    "url": "https://api.example.com/graphql",
                    "query": "query Records { records { id } }",
                    "variables": '{"region":"{{plugin.config.region}}"}',
                },
            },
            {
                "key": "format",
                "display_name": "Format result",
                "description": "Existing transform adapter",
                "adapter_type": "transform",
                "config_template": {"template": "Result: {{last_output}}"},
            },
        ]
    )
    created = client.post("/api/plugins/drafts", json={"manifest": graphql})
    assert created.status_code == 201, created.text
    plugin_id = created.json()["id"]
    assert client.post(f"/api/plugins/drafts/{plugin_id}/publish").status_code == 200
    installed = client.post(f"/api/plugins/{plugin_id}/install", json={}).json()
    types = {node["type"]: node for node in installed["nodes"]}
    assert types["plugin:acme-connector:query"]["adapter_type"] == "tool"
    body = json.loads(types["plugin:acme-connector:query"]["default_data"]["httpBody"])
    assert body["query"].startswith("query Records")
    assert body["variables"] == {"region": "global"}
    assert types["plugin:acme-connector:format"]["default_data"]["template"] == "Result: {{last_output}}"
    assert types["plugin:acme-connector:format"]["adapter_type"] == "transform"


def test_resolution_requires_enabled_install_and_never_executes_manifest_code(client):
    detail = create_and_publish(client)
    installation = client.post(f"/api/plugins/{detail['id']}/install", json={}).json()
    graph = {
        "nodes": [{"id": "plugin-node", "data": {"nodeType": "plugin:acme-connector:fetch"}}],
        "edges": [],
    }
    user_id = uuid4()
    with SessionLocal() as db:
        row = db.query(marketplace_models.PluginInstallation).filter_by(id=UUID(installation["id"])).one()
        row.user_id = user_id
        db.commit()
        resolved = resolve_plugin_graph(db, graph, user_id)
        data = resolved["nodes"][0]["data"]
        assert data["nodeType"] == "tool"
        assert data["pluginType"] == "plugin:acme-connector:fetch"
        assert data["httpMethod"] == "POST"
        row.user_id = DEFAULT_DEV_USER_ID
        db.commit()
        definitions = client.get("/api/plugins/installed").json()[0]["nodes"]
        assert definitions[0]["default_data"]["pluginVersion"] == "1.0.0"
        row.user_id = user_id
        row.enabled = False
        db.commit()
        with pytest.raises(PluginError, match="not installed and enabled"):
            resolve_plugin_graph(db, graph, user_id)


def test_secret_and_disabled_or_foreign_release_cannot_be_substituted(client, monkeypatch):
    detail = create_and_publish(client)
    installation = client.post(f"/api/plugins/{detail['id']}/install", json={}).json()
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "aegis_api_key", "owner")
    monkeypatch.setattr(settings, "aegis_api_key_user_map", json.dumps({
        "other": {"user_id": str(uuid4()), "role": "editor"},
    }))
    assert client.post(
        f"/api/plugins/installations/{installation['id']}/upgrade",
        json={"release_id": str(uuid4())},
    ).status_code == 401
    other = {"X-Aegis-API-Key": "other"}
    assert client.post(
        f"/api/plugins/installations/{installation['id']}/upgrade",
        json={"release_id": str(uuid4())}, headers=other,
    ).status_code == 404
