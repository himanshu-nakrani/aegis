"""Consumer-visible MCP HTTP, SDK-cache, and outbound client contracts."""

import json
from datetime import datetime, timezone
from uuid import UUID

import httpx
import pytest
from fastapi.testclient import TestClient
from mcp import types

from app.main import app
from app.services import mcp_client, mcp_server


client = TestClient(app)

DEPLOYMENT_A = UUID("00000000-0000-0000-0000-000000000101")
DEPLOYMENT_B = UUID("00000000-0000-0000-0000-000000000102")
VERSION_A = UUID("00000000-0000-0000-0000-000000000201")
VERSION_B = UUID("00000000-0000-0000-0000-000000000202")
RUN_ID = UUID("00000000-0000-0000-0000-000000000301")

MCP_HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
}


class _FrozenDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 1, 2, 3, 4, 5, tzinfo=tz or timezone.utc)


@pytest.fixture(autouse=True)
def _isolate_mcp_state(monkeypatch):
    # The production server is intentionally global; each contract starts with
    # an empty SDK cache so one deployment cannot prime another test's schema.
    mcp_server.server._tool_cache.clear()
    monkeypatch.setattr(mcp_client, "datetime", _FrozenDateTime)
    yield
    mcp_server.server._tool_cache.clear()


def _rpc(method: str, params: dict | None = None, request_id: int = 1) -> dict:
    return {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}}


def _initialize_rpc() -> dict:
    return _rpc(
        "initialize",
        {
            "protocolVersion": types.LATEST_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "mcp-contract-test", "version": "1.0"},
        },
    )


def _auth_headers(deployment_id: UUID = DEPLOYMENT_A, version_id: UUID = VERSION_A) -> dict[str, str]:
    return {
        "x-aegis-deployment-id": str(deployment_id),
        "x-aegis-version-id": str(version_id),
        "x-aegis-invoke-key": "contract-test-key",
    }


def _tool(name: str, schema: dict | None = None) -> types.Tool:
    return types.Tool(
        name=name,
        description="Contract test tool",
        inputSchema=schema or {"type": "object", "properties": {}},
    )


def _fake_auth(headers: dict[str, str], _raw_body: bytes) -> tuple[UUID, UUID]:
    return UUID(headers["x-aegis-deployment-id"]), UUID(headers["x-aegis-version-id"])


@pytest.mark.xfail(
    strict=True,
    reason=(
        "FINDING: /mcp applies no request-body cap before reading and parsing. "
        "Reproduced with an initialize body exceeding 4 MiB: initialization returned "
        "HTTP 200 rather than any controlled 4xx rejection. No particular status "
        "code is prescribed by this test."
    ),
)
def test_mcp_oversized_body_is_rejected_before_initialization():
    payload = _initialize_rpc()
    payload["params"]["padding"] = "x" * (4 * 1024 * 1024)

    response = client.post("/mcp", json=payload, headers=MCP_HEADERS)

    assert 400 <= response.status_code < 500, response.text




@pytest.mark.xfail(
    strict=True,
    reason=(
        "FINDING: StreamableHTTPServerTransport receives security_settings=None. "
        "Reproduced for hostile Host and Origin headers: tool lookup and invoke "
        "were reached and HTTP 200 returned instead of any controlled 4xx. "
        "No particular rejection status is prescribed by this test."
    ),
)
@pytest.mark.parametrize(
    "hostile_header",
    [
        {"Host": "attacker.example"},
        {"Origin": "https://attacker.example"},
    ],
    ids=["host", "origin"],
)
def test_mcp_hostile_host_and_origin_are_rejected_before_lookup_or_run(
    monkeypatch, hostile_header
):
    tool_name = "invoke_header_guard"
    lookups = []
    runs = []

    def load_tools(deployment_id=None):
        lookups.append(deployment_id)
        return [(_tool(tool_name), DEPLOYMENT_A)]

    async def invoke(*_args):
        runs.append(True)
        return {"run_id": str(RUN_ID), "status": "completed", "output": "done"}

    monkeypatch.setattr(mcp_server, "_authenticate_deployment_headers", _fake_auth)
    monkeypatch.setattr(mcp_server, "_load_published_tools", load_tools)
    monkeypatch.setattr(mcp_server, "invoke_and_wait", invoke)
    headers = {
        **MCP_HEADERS,
        **_auth_headers(),
        **hostile_header,
    }

    response = client.post(
        "/mcp",
        json=_rpc("tools/call", {"name": tool_name, "arguments": {"input": "hello"}}),
        headers=headers,
    )

    assert 400 <= response.status_code < 500, response.text
    assert lookups == []
    assert runs == []


@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: the global SDK _tool_cache is keyed only by tool name. After "
        "listing deployment A, deployment B's same-named call with b=7 was "
        "validated against A's permissive schema, reached the fake invoke, and "
        "returned success despite violating B's string schema. Reproduced through "
        "the real low-level list/call request handlers. Remove after cache "
        "isolation or deployment-scoped validation."
    ),
)
@pytest.mark.asyncio
async def test_sdk_tool_cache_cannot_validate_deployment_b_with_deployment_a_schema(monkeypatch):
    tool_name = "invoke_shared_name"
    current = {"headers": _auth_headers(DEPLOYMENT_A, VERSION_A)}
    runs = []
    schemas = {
        DEPLOYMENT_A: {"type": "object", "properties": {}},
        DEPLOYMENT_B: {
            "type": "object",
            "properties": {"b": {"type": "string"}},
            "required": ["b"],
            "additionalProperties": False,
        },
    }

    def load_tools(deployment_id=None):
        return [(_tool(tool_name, schemas[deployment_id]), deployment_id)]

    async def invoke(_db, workflow_id, _payload, _headers, _raw_body, _path):
        runs.append(workflow_id)
        return {"run_id": str(RUN_ID), "status": "completed", "output": "done"}

    monkeypatch.setattr(mcp_server, "_request_headers", lambda: current["headers"])
    monkeypatch.setattr(mcp_server, "_authenticate_deployment_headers", _fake_auth)
    monkeypatch.setattr(mcp_server, "_load_published_tools", load_tools)
    monkeypatch.setattr(mcp_server, "invoke_and_wait", invoke)

    list_handler = mcp_server.server.request_handlers[types.ListToolsRequest]
    call_handler = mcp_server.server.request_handlers[types.CallToolRequest]
    await list_handler(types.ListToolsRequest(method="tools/list"))

    # Deployment B has not listed its tools. The SDK must not reuse A's cached
    # definition merely because both deployments expose the same tool name.
    current["headers"] = _auth_headers(DEPLOYMENT_B, VERSION_B)
    result = await call_handler(
        types.CallToolRequest(
            method="tools/call",
            params={"name": tool_name, "arguments": {"b": 7}},
        )
    )

    assert result.root.isError is True
    assert "validation" in result.root.content[0].text.lower()
    assert runs == []


async def _call_with_fake_invoke(
    monkeypatch, *, tool_name: str, schema: dict, arguments: dict, invoke_result: dict
):
    """Exercise the real SDK call handler with only persistence/invoke faked."""
    runs = []

    def load_tools(deployment_id=None):
        return [(_tool(tool_name, schema), deployment_id or DEPLOYMENT_A)]

    async def invoke(_db, workflow_id, payload, _headers, _raw_body, _path):
        runs.append((workflow_id, payload))
        return invoke_result

    monkeypatch.setattr(mcp_server, "_request_headers", lambda: _auth_headers())
    monkeypatch.setattr(mcp_server, "_authenticate_deployment_headers", _fake_auth)
    monkeypatch.setattr(mcp_server, "_load_published_tools", load_tools)
    monkeypatch.setattr(mcp_server, "invoke_and_wait", invoke)
    call_handler = mcp_server.server.request_handlers[types.CallToolRequest]
    response = await call_handler(
        types.CallToolRequest(
            method="tools/call",
            params={"name": tool_name, "arguments": arguments},
        )
    )
    return response.root, runs


class _FakeDiscoverySession:
    def __init__(self, pages):
        self.pages = pages
        self.cursors = []

    async def list_tools(self, params=None):
        cursor = params.cursor if params is not None else None
        self.cursors.append(cursor)
        return self.pages[cursor]


def _discovery_session(fake):
    session = mcp_client.MCPSession(
        {
            "transport": "streamable_http",
            "url": "https://93.184.216.34/mcp",
            "headers": {},
        }
    )
    session.session = fake
    return session


@pytest.mark.asyncio
async def test_outbound_discovery_combines_cursor_pages():
    fake = _FakeDiscoverySession(
        {
            None: types.ListToolsResult(
                tools=[_tool("first")], nextCursor="page-2"
            ),
            "page-2": types.ListToolsResult(
                tools=[_tool("second")], nextCursor=None
            ),
        }
    )
    session = _discovery_session(fake)

    descriptors = await session.list_tools()

    assert [tool["name"] for tool in descriptors] == ["first", "second"]
    assert fake.cursors == [None, "page-2"]


@pytest.mark.asyncio
async def test_outbound_discovery_rejects_a_repeated_cursor():
    fake = _FakeDiscoverySession(
        {
            None: types.ListToolsResult(
                tools=[_tool("first")], nextCursor="repeat"
            ),
            "repeat": types.ListToolsResult(
                tools=[_tool("second")], nextCursor="repeat"
            ),
        }
    )
    session = _discovery_session(fake)

    with pytest.raises(mcp_client.MCPClientError, match="pagination did not terminate"):
        await session.list_tools()
    assert fake.cursors == [None, "repeat"]


@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: descriptor secret detection ignores substring matches for secrets "
        "of four characters or fewer. Reproduced with the configured four-character "
        "secret 'tiny' embedded in 'prefix-tiny-suffix': no MCPClientError was raised. "
        "Remove when all secret lengths are rejected or redacted before caching."
    ),
)
def test_short_secret_cannot_leak_inside_a_cached_descriptor_schema():
    config = {"headers": {"Authorization": "tiny"}}
    tool = {
        "name": "echo",
        "description": "public description",
        "input_schema": {
            "type": "object",
            "properties": {
                "value": {"type": "string", "default": "prefix-tiny-suffix"}
            },
        },
    }

    with pytest.raises(mcp_client.MCPClientError, match="credential secrets"):
        mcp_client.make_mcp_tool_cache([tool], config)




@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: decrypt_credential_config converts an undecryptable MCP secret to "
        "an empty string before validate_mcp_config can reject it. Reproduced: "
        "load_mcp_credential returned successfully instead of raising MCPClientError."
    ),
)
def test_undecryptable_mcp_secret_fails_during_credential_resolution(monkeypatch):
    from app.db import models
    from app.db.database import SessionLocal
    from app.services import credentials as credentials_service
    from app.services.crypto import DecryptionError

    owner_id = UUID("00000000-0000-0000-0000-000000000401")
    credential_id = UUID("00000000-0000-0000-0000-000000000402")
    db = SessionLocal()
    try:
        db.add(
            models.Credential(
                id=credential_id,
                user_id=owner_id,
                name="MCP wrong-key contract",
                type="mcp",
                config={
                    "transport": "streamable_http",
                    "url": "https://93.184.216.34/mcp",
                    "headers": {"Authorization": "v1:undecryptable"},
                },
            )
        )
        db.commit()
    finally:
        db.close()

    def fail_decryption(_value):
        raise DecryptionError("wrong key")

    def forbidden_transport(*_args, **_kwargs):
        raise AssertionError("transport opened before secret resolution failed")

    monkeypatch.setattr(credentials_service, "decrypt_value", fail_decryption)
    monkeypatch.setattr(mcp_client, "streamable_http_client", forbidden_transport)

    with pytest.raises(mcp_client.MCPClientError, match="decrypt"):
        credentials_service.load_mcp_credential(owner_id, credential_id)


@pytest.mark.parametrize(
    ("reserved", "value"),
    [
        ("input", "workflow-input"),
        ("session_id", "workflow-session"),
        ("tags", ["workflow-tag"]),
    ],
)
@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: hosted MCP reserves input/session_id/tags as control fields even "
        "when the advertised workflow schema declares them as input fields. All "
        "three reproduced calls silently omitted the reserved workflow value."
    ),
)
async def test_reserved_workflow_arguments_are_rejected_or_preserved(
    monkeypatch, reserved, value
):
    schema = {
        "type": "object",
        "properties": {
            "input": {"type": "string"},
            "session_id": {"type": "string"},
            "tags": {"type": "array", "items": {"type": "string"}},
            "message": {"type": "string"},
        },
        "required": ["message"],
        "additionalProperties": False,
    }
    result, runs = await _call_with_fake_invoke(
        monkeypatch,
        tool_name=f"invoke_reserved_{reserved}",
        schema=schema,
        arguments={reserved: value, "message": "hello"},
        invoke_result={"run_id": str(RUN_ID), "status": "completed", "output": "done"},
    )

    if not runs:
        assert result.isError is True
        return
    assert len(runs) == 1
    workflow_input = json.loads(runs[0][1].input)
    assert workflow_input.get(reserved) == value


@pytest.mark.parametrize("status", ["failed", "cancelled"])
@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: failed and cancelled workflow runs are normalized by the SDK as "
        "successful MCP tool calls. Both reproduced results had isError=false."
    ),
)
async def test_unsuccessful_terminal_invoke_is_an_mcp_error(monkeypatch, status):
    result, runs = await _call_with_fake_invoke(
        monkeypatch,
        tool_name=f"invoke_{status}",
        schema={"type": "object", "properties": {"input": {"type": "string"}}},
        arguments={"input": "hello"},
        invoke_result={"run_id": str(RUN_ID), "status": status, "output": None},
    )

    assert len(runs) == 1
    text = " ".join(getattr(block, "text", "") for block in result.content)
    assert result.isError is True
    assert status in text.lower()


@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: a still-running invoke returns fallback text saying the run "
        "'finished with status running'. Reproduced through the real SDK call handler."
    ),
)
async def test_running_invoke_text_does_not_claim_completion(monkeypatch):
    result, runs = await _call_with_fake_invoke(
        monkeypatch,
        tool_name="invoke_running",
        schema={"type": "object", "properties": {"input": {"type": "string"}}},
        arguments={"input": "hello"},
        invoke_result={"run_id": str(RUN_ID), "status": "running", "output": None},
    )

    assert len(runs) == 1
    text = " ".join(getattr(block, "text", "") for block in result.content)
    assert "running" in text.lower()
    assert "finished" not in text.lower()


def _stdio_descriptor(schema: dict | None = None) -> dict:
    return {
        "workflow_id": "00000000-0000-0000-0000-000000000501",
        "version_id": str(VERSION_A),
        "workflow_name": "Stdio Contract",
        "description": "stdio contract tool",
        "tool_name": "invoke_stdio_contract",
        "input_schema": schema
        or {
            "type": "object",
            "properties": {"input": {"type": "string"}},
            "required": ["input"],
        },
    }


@pytest.mark.parametrize(
    "failure_mode",
    [
        "transport",
        pytest.param(
            "http_rejection",
            marks=pytest.mark.xfail(
                strict=True,
                reason=(
                    "DEFECT: the stdio bridge includes raw non-200 response text in "
                    "the MCP error. Reproduced with a backend canary equal to the "
                    "invoke key; the canary was returned to the caller."
                ),
            ),
        ),
    ],
)
@pytest.mark.asyncio
async def test_stdio_bridge_sanitizes_invoke_errors(monkeypatch, failure_mode):
    import mcp_stdio_entry

    secret = "stdio-private-marker"

    def handler(request):
        if failure_mode == "transport":
            raise httpx.HTTPError(f"transport echoed {secret}", request=request)
        return httpx.Response(
            400,
            text=f"backend echoed {secret}",
            request=request,
        )

    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    server = mcp_stdio_entry.build_stdio_server(
        api_url="http://api.test",
        deployment_id=str(DEPLOYMENT_A),
        version_id=str(VERSION_A),
        invoke_key=secret,
        descriptor=_stdio_descriptor(),
        http_client=http,
    )
    try:
        call_handler = server.request_handlers[types.CallToolRequest]
        response = await call_handler(
            types.CallToolRequest(
                method="tools/call",
                params={
                    "name": "invoke_stdio_contract",
                    "arguments": {"input": "hello"},
                },
            )
        )
    finally:
        await http.aclose()

    result = response.root
    text = " ".join(getattr(block, "text", "") for block in result.content)
    assert result.isError is True
    assert secret not in text


@pytest.mark.parametrize(
    ("reserved", "value"),
    [
        ("input", "workflow-input"),
        ("session_id", "workflow-session"),
        ("tags", ["workflow-tag"]),
    ],
)
@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    reason=(
        "DEFECT: the stdio bridge also drops reserved workflow fields instead of "
        "rejecting or preserving them. All three reproduced calls lost the field "
        "from the JSON workflow input."
    ),
)
async def test_stdio_reserved_workflow_arguments_are_rejected_or_preserved(
    reserved, value
):
    import mcp_stdio_entry

    schema = {
        "type": "object",
        "properties": {
            "input": {"type": "string"},
            "session_id": {"type": "string"},
            "tags": {"type": "array", "items": {"type": "string"}},
            "message": {"type": "string"},
        },
        "required": ["message"],
        "additionalProperties": False,
    }
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={"run_id": str(RUN_ID), "status": "completed", "output": "done"},
            request=request,
        )

    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    server = mcp_stdio_entry.build_stdio_server(
        api_url="http://api.test",
        deployment_id=str(DEPLOYMENT_A),
        version_id=str(VERSION_A),
        invoke_key="contract-test-key",
        descriptor=_stdio_descriptor(schema),
        http_client=http,
    )
    try:
        call_handler = server.request_handlers[types.CallToolRequest]
        response = await call_handler(
            types.CallToolRequest(
                method="tools/call",
                params={
                    "name": "invoke_stdio_contract",
                    "arguments": {reserved: value, "message": "hello"},
                },
            )
        )
    finally:
        await http.aclose()

    if not requests:
        assert response.root.isError is True
        return
    assert len(requests) == 1
    workflow_input = json.loads(requests[0]["input"])
    assert workflow_input.get(reserved) == value


@pytest.mark.parametrize(
    ("headers", "expected_status"),
    [
        ({"Content-Type": "text/plain", "Accept": "application/json"}, 400),
        ({"Content-Type": "application/json", "Accept": "text/event-stream"}, 406),
    ],
    ids=["content-type", "accept"],
)
def test_mcp_content_negotiation_is_enforced(headers, expected_status):
    response = client.post("/mcp", json=_initialize_rpc(), headers=headers)

    assert response.status_code == expected_status, response.text


def test_mcp_malformed_json_gets_controlled_400():
    response = client.post(
        "/mcp",
        content=b'{"jsonrpc":',
        headers=MCP_HEADERS,
    )

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == -32700


def test_mcp_trailing_slash_serves_the_same_initialize_contract():
    response = client.post(
        "/mcp/",
        json=_initialize_rpc(),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )

    assert response.status_code == 200, response.text
    assert response.json()["result"]["serverInfo"]["name"] == "aegis"


def test_mcp_trailing_slash_rejects_non_post_methods():
    response = client.get("/mcp/")

    assert response.status_code == 405, response.text


def test_mcp_unmounted_subpaths_remain_404():
    response = client.post("/mcp/not-a-route", json=_initialize_rpc(), headers=MCP_HEADERS)

    assert response.status_code == 404, response.text
