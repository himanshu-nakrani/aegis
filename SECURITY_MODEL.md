# Aegis — Threat Model

_Repository: himanshu-nakrani/aegis. The deployment files reviewed here are `backend/Dockerfile` and `docker-compose.yml`; deployment assumptions come from the user and from `.env.example`._

## 1. System overview and trust boundaries

Aegis is a visual agent-workflow workbench. Its operators build graph workflows (LLM agents, tools, routers, guardrails, evals) on a canvas, run them through Google ADK and LiteLLM, publish them, and expose them to external callers.

**Deployment (user):** not deployed yet. Treat it as **internet-facing**, with `AUTH_ENABLED=true`.

Trust boundaries:
1. **Internet → backend.** The application HTTP middleware runs in this order: `viewer_role_middleware`, `rate_limit_middleware`, `CORSMiddleware` (`CORS_ORIGINS`), then `otel_http_middleware`. Requests not short-circuited there reach routing and route-specific auth.
2. **Account-key holders vs. deployment-credential holders.** Account keys (`AEGIS_API_KEY`, `AEGIS_API_KEY_USER_MAP`) reach account routes under `/api/*` and `/v1/*`. Deployment credentials (`aegis_inv_` invoke keys, `aegis_wh_` webhook secrets, `aegis_chat_` chat tokens and HMAC chat sessions) are scoped to their own deployment.
3. **Workflow runtime → outside world.** LLM providers, HTTP nodes, MCP servers, search, integrations (Slack, SMTP, Postgres), and LangSmith/OTLP export.
4. **Code-node sandbox.** CPython runs under WASI/Wasmtime in a secret-free subprocess (`services/code_sandbox.py`, `code_sandbox_worker.py`).
5. **Frontend proxy.** Next.js route handlers (`frontend/src/app/api/{runs,observability,chat}/**/route.ts`) forward to the backend.

## 2. Components

| Component | Code |
|---|---|
| **Web UI** | `frontend/src/` (Next.js app and canvas; the account API key is held in `localStorage` via `src/lib/auth.ts`) |
| **Frontend Proxy** | `frontend/src/app/api/**/route.ts` (SSE and hosted-chat session cookie exchange) |
| **Account API** | `backend/app/api/*` account routes, including `/v1/ingest/runs` in `api/platform.py` (+ `services/otlp_ingest.py`); `backend/app/auth/deps.py`, middleware in `backend/app/main.py`, `services/rate_limit.py` |
| **Public Invocation Surface** | `api/platform.py` (`/v1/invoke`, `/v1/workflows/{workflow_id}/invoke`, `/v1/deployments/{deployment_id}/descriptor`), `api/chat.py`, `api/mcp.py` + `services/mcp_server.py`, `api/event_webhooks.py`, `services/deployments.py`, `services/chat_session.py`, `services/invoke_runner.py` |
| **Workflow Runtime** | `services/compiler.py`, `executor.py`, `node_handlers.py`, `expressions.py`, `agent_tools.py`, `mcp_client.py`, `url_safety.py`, `integrations.py`, `llm_providers/`, guardrails, `code_sandbox*.py`, `run_worker.py` / `backend/worker.py`, `schedule_worker.py` |
| **Knowledge & Data** | `services/documents.py`, `knowledge_*`, `vector_stores.py`, `app/db/*`, `alembic/` |
| **Secrets & Telemetry** | `services/crypto.py`, `services/credentials.py`, `services/tracing.py` (LangSmith/OTLP scrubbing), `logging_config.py` |
| **CI / CLI** | `.github/workflows/*.yml`, `cli/` |

## 3. Entry points and who can reach them

| Entry point | Auth | Reachable by |
|---|---|---|
| `/api/*` account routes | `get_current_user_id` (header `X-Aegis-API-Key` or Bearer). Viewer keys are blocked on mutating methods by `viewer_role_middleware`. Deployment credential management uses `get_owner_user_id` and checks workflow ownership. Instance-wide settings (`PATCH /api/meta/ops-config`) use `get_admin_user_id`: only the root `AEGIS_API_KEY` or a mapped `admin` key | Account-key holders (one trusted team) |
| `/api/knowledge/drive/callback` | No account key; checks the OAuth attempt's state and browser binding. The callback does not exchange a code or store a grant | Browser returning from Drive OAuth |
| `/v1/invoke`, `/v1/workflows/{workflow_id}/invoke` | `authenticate_invoke`: SHA-256 invoke-key digest compared with `hmac.compare_digest`, or a signature bound to path, deployment, version and body, with nonce receipts | Known customers/partners with deployment credentials |
| `/v1/deployments/{deployment_id}/descriptor` | `X-Aegis-Invoke-Key` checked against the requested deployment's invoke-key hash | Deployment's invoke-key holders |
| `/v1/chat/session` → `/v1/chat/invoke` | A valid, unexpired `aegis_chat_` token → HMAC session token (`chat_session.py`, signed with `APP_ENCRYPTION_KEY`, falling back to `AEGIS_API_KEY`, then a per-process random secret). Invoke checks the backing token and revocation timestamp | Partners' end users holding a chat link |
| `/mcp` | Deployment invoke-key or signature headers (`_authenticate_deployment_headers`); no account auth dependency or viewer-role check | Partner MCP clients |
| `/v1/webhooks/{workflow_id}` | `authenticate_event_webhook`: `X-Aegis-Event-Token` checked against the invoke-key hash, deployment-secret HMAC with nonce receipts, or configured Slack signature verification | Partner systems / Slack |
| `/v1/ingest/runs` | `get_current_user_id` (account key when auth is enabled); viewer keys are blocked by the middleware | Account editor-key holders when auth is enabled |
| `/health` | None | Anyone (service/version, auth flag, DB/scheduler/worker status, run/job counts and limits, and tracing status/config including LangSmith project and tracing UI URL when configured) |
| Next.js `/api/runs/{id}/stream`, `/api/observability/stream`, `/api/chat/*` | SSE proxies forward `X-Aegis-API-Key` and the run proxy forwards resume hints; chat handlers build upstream requests from the chat token, session cookie or explicit credential | Browser users |

## 4. Assets and sensitivity

- **Provider API keys** in server env (`GOOGLE_API_KEY`, `OPENAI_API_KEY`, …): critical. Exfiltration costs money and the keys are reusable.
- **Stored credential secrets** (`credentials` table, Fernet `v1:` with a valid `APP_ENCRYPTION_KEY`; otherwise general credential storage can fall back to plaintext): critical.
- **`APP_ENCRYPTION_KEY`, `AEGIS_API_KEY`, `AEGIS_API_KEY_USER_MAP`**: critical. The account keys gate account access when auth is enabled; the encryption key or primary account key can sign chat sessions. Mapped account keys are not used for session signing.
- **Deployment credentials** (invoke keys, chat tokens, webhook secrets): high. Each grants only its own deployment.
- **Workflow graphs, prompts, datasets, knowledge documents, run inputs and outputs, session history**: medium to high. They may hold partner and customer data.
- **Run budget / LLM quota**: medium (denial of wallet).

## 5. Attacker profiles that matter

- **Unauthenticated internet attacker** (user: internet-facing). Targets: auth bypass of account APIs, `/health` and other unauthenticated routes, rate-limit evasion, brute force of deployment credentials, and CORS or proxy misconfiguration.
- **Deployment-credential holder (customer/partner) or their end users** (user: published workflows are used by known customers/partners only). They are outside the trust boundary. Targets: escaping to another deployment or to the account APIs, reading other chat sessions' history, steering agents through prompt injection into tools / HTTP / MCP to exfiltrate secrets or reach internal networks (SSRF), and denial of wallet.
- **Content injected through external data** (webhook bodies, retrieved documents, web search, MCP tool output): indirect prompt injection into tool-using agents.
- **Not in scope as attackers (user):** account-key holders, who are all one trusted team, and workflow authors with editor keys, who are trusted operators.

## 6. Existing controls

- Header-only account API-key resolution (no `?api_key=`), constant-time key comparison, and clearing of the placeholder primary key (`config.py`). Invoke keys are refused by `get_current_user_id`.
- When auth is enabled, `viewer_role_middleware` blocks viewer keys on `POST`, `PUT`, `PATCH` and `DELETE` under `/api/` and `/v1/`, except `/v1/chat/*` and the two invoke routes (including trailing slashes). It still applies to event webhook and ingest POSTs.
- Invoke keys and chat tokens are stored as SHA-256 hashes. Aegis webhook signing secrets are stored encrypted and require a valid encryption key. Aegis HMAC requests bind the path, deployment and body (and the version for invoke), and use timestamp and nonce checks with replay receipts.
- Chat sessions are HMAC-signed, carry the backing chat-token fingerprint, honor revocation, and namespace session ids per `sid` (`_bind_session_id`).
- SSRF guards in `url_safety.py`: blocked hostnames and non-public IP ranges; `safe_http_request` pins DNS results, revalidates redirects and strips authorization on redirects that change scheme, host or effective port. The MCP client pins HTTP destinations and requires public IPs unless the hostname is explicitly listed in `MCP_ALLOWED_HOSTS`. Outbound MCP stdio is disabled unless `MCP_STDIO_ENABLED` is true. Node `apiBase`/`api_base`, experiment `api_base` and bound-credential `base_url` overrides are rejected, including node overrides for keyless Ollama.
- Code nodes: AST restrictions plus a WASI sandbox with fuel, memory and timeout limits, run in a secret-free subprocess.
- Document parsing caps upload size and applies a zip expansion-ratio check to DOCX (`documents.py`). Regex safety checks apply to user regexes (`regex_safety.py`, `_validate_mcp_regex`).
- LangSmith export is disabled by default. When enabled, it is metadata-only unless `LANGSMITH_CAPTURE_CONTENT` is enabled, and the secret scrubber runs on the LangSmith export path.
- Request middleware rate-limits `/api/*`, `/v1/*` and `/mcp` when auth is enabled. For requests without an account token, it uses the leftmost `X-Forwarded-For` value if nonempty and if `request.client.host` is classified as private or loopback (`_client_key` and `_peer_is_trusted_proxy` in `rate_limit.py`); otherwise it uses the client address. Aegis has no explicit trusted-proxy list. Authenticated deployment run creation has a separate per-deployment limit, independent of `AUTH_ENABLED`.
- Earlier audit regressions are covered in `backend/tests/test_security_fixes.py`, `backend/tests/test_audit_p1_fixes.py` and `backend/tests/test_audit_p1_p2_fixes.py` (see `bugs.md` and `docs/audit-2026-08-07.md`).

## 7. Security invariants

- **Authentication (CWE-287/306).** Account routes depend on `get_current_user_id` or `get_owner_user_id` from `app/auth/deps.py`; the Drive callback uses state and browser binding instead of account auth. Middleware does not enforce account authentication. Credential-native routes must authenticate before returning protected data or creating a run; credential verification can itself read deployment records. **Escape hatch:** `AUTH_ENABLED=false` (the default) returns the dev user from the account dependency after its invoke-key rejection; it does not disable deployment credential checks. Production must set it to true.
- **Authorization / deployment scoping (CWE-639/863).** Client-supplied ids can select a target to look up, but they do not authorize access. `chat_invoke` takes the deployment, workflow and version from signed claims; invoke checks that the requested target is the published deployment and validates credentials for that target. Cross-user `user_id` filtering (`_get_user_workflow`, `_get_user_run`, `knowledge_library.get_owned`) exists but is not a boundary the user relies on (one trusted team).
- **Viewer role (CWE-285).** Mutating account routes outside the viewer middleware's path coverage must enforce the account role themselves. `/mcp` uses deployment credentials, not account roles.
- **SSRF and egress (CWE-918).** HTTP nodes and the Slack outbound integration use `url_safety.safe_http_request`; MCP HTTP uses `mcp_client._resolve_endpoint` with pinned transport. Fixed-endpoint search and model provider clients do not all use that transport. Provider bases come from operator configuration or provider defaults; Ollama's operator-configured base is LAN-validated. Calling `httpx`/`requests` directly on a caller-influenced URL or allowing caller-controlled provider bases would break this boundary. Integrations (SMTP host, Postgres DSN) are editor-configured: accepted risk unless external input controls them.
- **Prompt injection / excessive agency (OWASP LLM01/LLM06).** External invoke, chat and webhook input renders into templates via `expressions.render_template`, which does pure path lookup with no eval. That input must not be able to choose tools, URLs, credentials or MCP servers that the author did not bind. Tool-call guardrails (`trace_plugin.before_tool_callback`) cover ADK agent tool calls only. Standalone tool nodes have no tool-call guardrail. **Gap:** nothing systematically prevents an agent that has both an HTTP tool and secrets in its context from exfiltrating data when prompted by an external caller.
- **Injection (CWE-89/78/94).** DB access uses SQLAlchemy, including raw SQL through `text()`; bind untrusted values rather than interpolate them into SQL. The editor-configured Postgres integration accepts `SELECT` or `WITH` and runs the query in a read-only transaction with bound template values. Code-node user Python runs via `exec` inside the WASI guest, not on the host interpreter.
- **XSS (CWE-79).** React escapes by default. The only `dangerouslySetInnerHTML` is the static `themeInitScript` in `frontend/src/app/layout.tsx`. Rendering LLM output as raw HTML or markdown with raw HTML enabled would break this. An XSS on the app's origin could expose an account key stored in `localStorage`.
- **CSRF (CWE-352).** Account APIs do not use ambient cookie credentials; they use header keys. The hosted-chat session cookie in `frontend/src/app/api/chat/session/route.ts` is httpOnly, with `Secure` and `SameSite=None` on HTTPS (otherwise `SameSite=Lax`). The decision uses the request URL by default and honors `X-Forwarded-Proto` only with `AEGIS_TRUST_X_FORWARDED_PROTO=1`. The Next.js invoke handler requires JSON and an Origin or Referer matching the request host.
- **Secrets and crypto (CWE-312/798/532).** Credential secrets are stored with `crypto.encrypt_value` (Fernet `v1:`); general credential storage can fall back to plaintext with a warning when the encryption key is missing or invalid. Chat-session HMAC uses `APP_ENCRYPTION_KEY`, falling back to `AEGIS_API_KEY`, then a per-process random secret. Secrets must never appear in run events, error strings, traces or MCP tool caches. `tracing.py` scrubs LangSmith exports; `make_mcp_tool_cache` checks discovered descriptors and `_redact_secrets` scrubs tool results.
- **File handling / DoS (CWE-400/409).** Knowledge document parsing (`documents.py`) caps input size and checks DOCX zip expansion. Code-node execution is bounded by `_sandbox_slots`. Live execution is constrained by `max_concurrent_runs`; invocation and webhook helpers check capacity, while scheduled runs and worker-mode dispatch have separate checks. Ingest records externally executed runs rather than starting execution.
- **Supply chain / CI.** `regression-gate.yml` uses `secrets.AEGIS_API_KEY`. Workflows must not use `pull_request_target` with untrusted checkout.

## 8. Out of scope / accepted risk (user)

- **Editor-to-server abuse** (user: workflow authors are trusted operators). This covers Code-node sandbox escape, SSRF to URLs the editor configures, MCP stdio, and editor-configured integrations (SMTP, Postgres) when only an editor key can trigger them. These remain in scope when an external caller can steer them.
- **Cross-user / tenant isolation between account-key holders** (user: one trusted team).

## 9. Open questions

- Will a reverse proxy or TLS terminator sit in front, and will it sanitize forwarded headers and be configured for the hosted chat's HTTPS detection?
- Will `APP_ENCRYPTION_KEY` always be set in production? It also signs chat sessions.
- Will inline mode or worker mode be used in production, and on Postgres?
