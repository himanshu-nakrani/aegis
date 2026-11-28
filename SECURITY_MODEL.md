# Aegis — Threat Model

_Repository: himanshu-nakrani/aegis. No infrastructure repository exists (the repo has only `backend/Dockerfile` and `docker-compose.yml`), so deployment assumptions come from the user and from `.env.example`._

## 1. System overview and trust boundaries

Aegis is a visual agent-workflow workbench. Its operators build graph workflows (LLM agents, tools, routers, guardrails, evals) on a canvas, run them through Google ADK and LiteLLM, publish them, and expose them to external callers.

**Deployment (user):** not deployed yet. Treat it as **internet-facing**, with `AUTH_ENABLED=true`.

Trust boundaries:
1. **Internet → backend.** Every request crosses CORS (`CORSMiddleware` in `main.py`, `CORS_ORIGINS`), then `rate_limit_middleware`, then `viewer_role_middleware`, then per-route auth dependencies.
2. **Account-key holders vs. deployment-credential holders.** Account keys (`AEGIS_API_KEY`, `AEGIS_API_KEY_USER_MAP`) reach `/api/*` and parts of `/v1/*`. Deployment credentials (`aegis_inv_` invoke keys, `aegis_wh_` webhook secrets, `aegis_chat_` chat tokens and HMAC chat sessions) reach only their own published deployment.
3. **Workflow runtime → outside world.** LLM providers, HTTP nodes, MCP servers, search, integrations (Slack, SMTP, Postgres), and LangSmith/OTLP export.
4. **Code-node sandbox.** CPython runs under WASI/Wasmtime in a secret-free subprocess (`services/code_sandbox.py`, `code_sandbox_worker.py`).
5. **Frontend proxy.** Next.js route handlers (`frontend/src/app/api/{runs,observability,chat}/**/route.ts`) forward to the backend.

## 2. Components

| Component | Code |
|---|---|
| **Web UI** | `frontend/src/` (Next.js app and canvas; the account API key is held in `localStorage` via `src/lib/auth.ts`) |
| **Frontend Proxy** | `frontend/src/app/api/**/route.ts` (SSE and hosted-chat session cookie exchange) |
| **Account API** | `backend/app/api/*` (except the public surfaces below), `backend/app/auth/deps.py`, middleware in `backend/app/main.py`, `services/rate_limit.py` |
| **Public Invocation Surface** | `api/platform.py` (`/v1/invoke`, `/v1/workflows/{id}/invoke`, `/v1/ingest/runs`, deploy descriptor), `api/chat.py`, `api/mcp.py` + `services/mcp_server.py`, `api/event_webhooks.py`, `services/deployments.py`, `services/chat_session.py`, `services/invoke_runner.py`, `services/otlp_ingest.py` |
| **Workflow Runtime** | `services/compiler.py`, `executor.py`, `node_handlers.py`, `expressions.py`, `agent_tools.py`, `mcp_client.py`, `url_safety.py`, `integrations.py`, `llm_providers/`, guardrails, `code_sandbox*.py`, `run_worker.py` / `backend/worker.py`, `schedule_worker.py` |
| **Knowledge & Data** | `services/documents.py`, `knowledge_*`, `vector_stores.py`, `app/db/*`, `alembic/` |
| **Secrets & Telemetry** | `services/crypto.py`, `services/credentials.py`, `services/tracing.py` (LangSmith/OTLP scrubbing), `logging_config.py` |
| **CI / CLI** | `.github/workflows/*.yml`, `cli/` |

## 3. Entry points and who can reach them

| Entry point | Auth | Reachable by |
|---|---|---|
| `/api/*` account routes | `get_current_user_id` (header `X-Aegis-API-Key` or Bearer). Viewer keys are blocked on mutating methods by `viewer_role_middleware`. Owner-only routes use `get_owner_user_id` | Account-key holders (one trusted team) |
| `/v1/invoke`, `/v1/workflows/{id}/invoke` | `authenticate_invoke`: SHA-256 invoke-key digest compared with `hmac.compare_digest`, or a signature bound to path, deployment, version and body, with nonce receipts | Known customers/partners holding invoke keys |
| `/v1/chat/session` → `/v1/chat/invoke` | `aegis_chat_` token hash → HMAC session token (`chat_session.py`, signed with `APP_ENCRYPTION_KEY`, falling back to `AEGIS_API_KEY`, falling back to a per-boot secret). Revocation via `chat_token_revoked_at` | Partners' end users holding a chat link |
| `/mcp` | Deployment invoke-key or signature headers (`_authenticate_deployment_headers`). Outside `/api` and `/v1`, so the account and viewer middleware does not apply | Partner MCP clients |
| `/v1/webhooks/{workflow_id}` | `authenticate_event_webhook`: `X-Aegis-Event-Token` or deployment-secret HMAC, plus replay receipts | Partner systems / Slack |
| `/v1/ingest/runs` | Account key | Account-key holders |
| `/health` | None | Anyone (exposes config booleans and counts) |
| Next.js `/api/*/stream`, `/api/chat/*` | Forwards the caller's headers | Browser users |

## 4. Assets and sensitivity

- **Provider API keys** in server env (`GOOGLE_API_KEY`, `OPENAI_API_KEY`, …): critical. Exfiltration costs money and the keys are reusable.
- **Stored credential secrets** (`credentials` table, Fernet `v1:` when `APP_ENCRYPTION_KEY` is set, plaintext otherwise): critical.
- **`APP_ENCRYPTION_KEY`, `AEGIS_API_KEY`, `AEGIS_API_KEY_USER_MAP`**: critical. Together they sign chat sessions and gate all account access.
- **Deployment credentials** (invoke keys, chat tokens, webhook secrets): high. Each grants only its own deployment.
- **Workflow graphs, prompts, datasets, knowledge documents, run inputs and outputs, session history**: medium to high. They may hold partner and customer data.
- **Run budget / LLM quota**: medium (denial of wallet).

## 5. Attacker profiles that matter

- **Unauthenticated internet attacker** (user: internet-facing). Targets: auth bypass of account APIs, `/health` and other unauthenticated routes, rate-limit evasion, brute force of deployment credentials, and CORS or proxy misconfiguration.
- **Deployment-credential holder (customer/partner) or their end users** (user: published workflows are used by known customers/partners only). They are outside the trust boundary. Targets: escaping to another deployment or to the account APIs, reading other chat sessions' history, steering agents through prompt injection into tools / HTTP / MCP to exfiltrate secrets or reach internal networks (SSRF), and denial of wallet.
- **Content injected through external data** (webhook bodies, retrieved documents, web search, MCP tool output): indirect prompt injection into tool-using agents.
- **Not in scope as attackers (user):** account-key holders, who are all one trusted team, and workflow authors with editor keys, who are trusted operators.

## 6. Existing controls

- Header-only API-key resolution (no `?api_key=`), constant-time key comparison, and rejection of the placeholder key (`config.py`). Invoke keys are refused on account APIs (`get_current_user_id`).
- `viewer_role_middleware` covers `/api/` and `/v1/` mutating methods, except the invoke and chat paths, which use deployment credentials.
- Deployment credentials are stored only as SHA-256 hashes. Signatures bind path, deployment, version and body, and nonce receipts prevent replay.
- Chat sessions are HMAC-signed, carry the backing chat-token fingerprint, honor revocation, and namespace session ids per `sid` (`_bind_session_id`).
- SSRF guards in `url_safety.py`: blocked hostnames; private, loopback, link-local, reserved, multicast and CGNAT ranges; DNS resolved and pinned; redirects re-validated; `Authorization` stripped on cross-host redirects. The MCP client has a host allow-list (`MCP_ALLOWED_HOSTS`) and pinned-IP transport. MCP stdio is disabled unless `MCP_STDIO_ENABLED`. Caller-supplied `apiBase` is rejected for keyed providers.
- Code nodes: AST restrictions plus a WASI sandbox with fuel, memory and timeout limits, run in a secret-free subprocess.
- Document parsing caps size and zip expansion ratio (`documents.py`). Regex safety checks apply to user regexes (`regex_safety.py`, `_validate_mcp_regex`).
- LangSmith export is metadata-only by default, and the secret scrubber runs on the export path.
- Rate limits are enforced when auth is enabled. `X-Forwarded-For` is trusted when the TCP peer is any private or loopback address (`_peer_is_trusted_proxy` in `rate_limit.py`); there is no explicit trusted-proxy list.
- `tests/test_security_fixes.py` holds regression tests for earlier audit findings (`bugs.md`, `docs/audit-2026-08-07.md`).

## 7. Security invariants

- **Authentication (CWE-287/306).** Every `/api/*` and account `/v1/*` route depends on `get_current_user_id` or `get_owner_user_id` from `app/auth/deps.py`. A new router that omits the dependency is unauthenticated, because the middleware only enforces the viewer role and not authentication. Public routes (`chat.py`, `event_webhooks.py`, `mcp.py`, invoke) must call `authenticate_invoke`, `authenticate_event_webhook`, `verify_session_token` or `_authenticate_deployment_headers` before any DB read or run creation. **Escape hatch:** `AUTH_ENABLED=false` (the default) makes every caller the dev user. Production must set it to true.
- **Authorization / deployment scoping (CWE-639/863).** The deployment is chosen by the credential, never by a client-supplied id. `chat_invoke` takes the deployment, workflow and version from the signed claims, and invoke compares the key digest against that deployment's `invoke_key_hash`. Cross-user `user_id` filtering (`_get_user_workflow`, `_get_user_run`, `knowledge_library.get_owned`) exists but is not a boundary the user relies on (one trusted team).
- **Viewer role (CWE-285).** Mutating methods with a viewer key are blocked by path-prefix middleware. A new mutating route outside `/api/` and `/v1/` (like `/mcp`) escapes the middleware, so the route itself must check the role.
- **SSRF and egress (CWE-918).** All runtime outbound HTTP goes through `url_safety.safe_http_request` / `validate_http_url`, through `mcp_client._resolve_endpoint` with pinned transport, or through operator-configured provider bases. Calling `httpx`/`requests` directly on a caller-influenced URL, or letting a node or credential set `apiBase`/`base_url`, breaks this. Only operator-configured endpoints and LAN-validated Ollama bases are allowed. Integrations (SMTP host, Postgres DSN) are editor-configured: accepted risk unless external input controls them.
- **Prompt injection / excessive agency (OWASP LLM01/LLM06).** External invoke, chat and webhook input renders into templates via `expressions.render_template`, which does pure path lookup with no eval. That input must not be able to choose tools, URLs, credentials or MCP servers that the author did not bind. Tool-call guardrails (`trace_plugin.before_tool_callback`) cover ADK agent tool calls only. Standalone tool nodes have no tool-call guardrail. **Gap:** nothing systematically prevents an agent that has both an HTTP tool and secrets in its context from exfiltrating data when prompted by an external caller.
- **Injection (CWE-89/78/94).** DB access goes through the SQLAlchemy ORM with bound parameters. Any `text()` with f-strings is unsafe. The Postgres integration allows `SELECT` only and is editor-configured. Code nodes never run on the host interpreter: `exec`/`eval` happen only inside the WASI guest.
- **XSS (CWE-79).** React escapes by default. The only `dangerouslySetInnerHTML` is the static `themeInitScript` in `app/layout.tsx`. Rendering LLM output as raw HTML or markdown with raw HTML enabled would break this. The account key sits in `localStorage`, so any XSS leads to key theft.
- **CSRF (CWE-352).** Account APIs use header keys, not cookies, so they are not vulnerable to CSRF. The hosted-chat session cookie is set by `frontend/src/app/api/chat/session/route.ts` (httpOnly). Its `Secure` flag trusts client `x-forwarded-proto`.
- **Secrets and crypto (CWE-312/798/532).** Credential secrets are stored with `crypto.encrypt` (Fernet `v1:`). Without `APP_ENCRYPTION_KEY` they are plaintext, with a warning. Chat-session HMAC uses `APP_ENCRYPTION_KEY`, falling back to `AEGIS_API_KEY`, falling back to a per-boot random secret. Secrets must never appear in run events, error strings, traces (`tracing.py` scrubber) or MCP tool caches (`_redact_secrets`).
- **File handling / DoS (CWE-400/409).** Uploads go through `documents.py`, which enforces size and zip-ratio caps. Code-node execution is bounded by `_sandbox_slots`. Run concurrency is limited by `max_concurrent_runs`, and every run-creating path (invoke, webhook, chat, MCP, schedule) must go through the shared gate.
- **Supply chain / CI.** `regression-gate.yml` uses `secrets.AEGIS_API_KEY`. Workflows must not use `pull_request_target` with untrusted checkout.

## 8. Out of scope / accepted risk (user)

- **Editor-to-server abuse** (user: workflow authors are trusted operators). This covers Code-node sandbox escape, SSRF to URLs the editor configures, MCP stdio, and editor-configured integrations (SMTP, Postgres) when only an editor key can trigger them. These remain in scope when an external caller can steer them.
- **Cross-user / tenant isolation between account-key holders** (user: one trusted team).

## 9. Open questions

- Will a reverse proxy or TLS terminator sit in front, and is `RATE_LIMIT_TRUSTED_PROXIES` (or similar) configured?
- Will `APP_ENCRYPTION_KEY` always be set in production? It also signs chat sessions.
- Will inline mode or worker mode be used in production, and on Postgres?
