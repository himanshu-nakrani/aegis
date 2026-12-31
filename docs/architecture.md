# Aegis — System Architecture

Aegis is a visual agent-workflow workbench: users compose graph workflows (LLM agents, tools,
routers, guardrails, evals) on a React Flow canvas, run them against real inputs via Google ADK
(Gemini natively; OpenAI, Anthropic, and other providers through LiteLLM), and operate them
through an observability/triage surface. Two apps live in one repo:
`backend/` (FastAPI, Python 3.12) and `frontend/` (Next.js 14 App Router, TypeScript).

The diagrams below are Mermaid and render directly on GitHub.

## 1. System overview

The frontend never talks to an LLM provider or touches the database. Workbench requests use
the typed client (`frontend/src/lib/api.ts`); run and observability streams use Next.js route
handlers under `src/app/api/*/stream/`. Hosted chat uses a separate pair of Next.js handlers
under `src/app/api/chat/`.

```mermaid
flowchart LR
    subgraph browser["Browser"]
        UI["Next.js 14 App Router UI<br/>React Flow canvas · TanStack Query<br/>frontend/src"]
    end
    subgraph nextsrv["Next.js server"]
        PROXY["SSE proxy route handlers<br/>src/app/api/*/stream"]
        CHAT["Hosted chat proxy<br/>src/app/api/chat/"]
    end
    subgraph fastapi["FastAPI backend (port 8000)"]
        MW["Middleware: CORS · viewer role · rate limits"]
        ROUTERS["Routers — app/api/*<br/>account or deployment auth"]
        SVC["Services — app/services/*"]
        SCHED["Cron scheduler"]
        STREAM["API stream broker"]
    end
    WORKER["Dedicated worker.py process"]
    EXEC["Run executor<br/>in API or worker process"]
    DB[("Postgres (prod) / SQLite (dev, tests)<br/>schema owned by Alembic")]
    ADK["Google ADK Runner"]
    LLM["LLM providers — Gemini native,<br/>others via LiteLLM"]

    UI -->|"typed client — src/lib/api.ts"| MW
    UI -->|"fetch SSE"| PROXY -->|"SSE"| MW
    UI --> CHAT -->|"/v1/chat/*"| MW
    MW --> ROUTERS --> SVC --> DB
    SVC -->|"inline dispatch"| EXEC
    SCHED -->|"creates scheduled runs"| DB
    SCHED -->|"inline dispatch"| EXEC
    WORKER -->|"claims queued runs"| DB
    WORKER --> EXEC --> ADK --> LLM
    EXEC -->|"events, checkpoints, approvals, results"| DB
    DB -->|"replay + Postgres notifications"| STREAM --> ROUTERS
```

## 2. Run pipeline (the core loop)

Workflow graphs are stored as JSON (`nodes` + `edges`). A run passes through three services in
order: **validation** (`graph_validation.py`, must be Trigger → … → End, acyclic, no orphan
edges), **compilation** (`compiler.py`, graph JSON → ADK `Workflow`; non-LLM node behaviors come
from `_make_*_fn` factories in `node_handlers.py`), and **execution** (`executor.py`, persists
each emitted event to `run_events` with a per-run seq, fans out to SSE subscribers through the
local `_RunEventBroker`, and wakes remote processes via Postgres LISTEN/NOTIFY; applies guardrail
policies and eval thresholds, and records observability rollups).

Phase 1 agent nodes use `agent_tools.py`: a native ADK `Agent(tools=[FunctionTool, ...])` runs inside a canvas-node wrapper. References point to disconnected builtin Tool declarations or owned/discovered MCP credential tools; declarations remain in stored canvas JSON but are excluded from the executable DAG. The wrapper renders instructions at execution, enforces `maxToolIterations`/`tokenBudget`, preserves node error branches, and stops whole-node retries once tool execution starts. Each invocation becomes a distinct child `RunSpan`, including parallel repeated calls and failures/cancellation. Token usage covers nested grounded Google Search and fails closed when accounting is unavailable.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Frontend
    participant API as app/api/runs.py
    participant VAL as graph_validation.py
    participant CMP as compiler.py
    participant W as worker.py
    participant EXE as executor.py
    participant ADK as ADK Runner + LLM provider
    participant DB as Database
    participant SSE as API stream broker + Next proxy

    UI->>API: POST /api/runs (workflow, input)
    API->>VAL: validate DAG (Trigger → … → End, acyclic)
    API->>DB: create WorkflowRun
    alt inline mode
        API->>EXE: schedule in API process
    else worker mode
        W->>DB: claim queued or pending run
        W->>EXE: execute in worker process
    end
    EXE->>CMP: compile_workflow(graph JSON)
    CMP-->>EXE: ADK Workflow (agents, join nodes, routed edges)
    EXE->>ADK: execute via Runner
    loop While the run executes
        ADK-->>EXE: node events and results
        EXE->>DB: append sequenced run events and persist results and checkpoints
        EXE-->>SSE: local broker delivery (inline)
        DB-->>SSE: replay, with cross-process notifications on Postgres
        SSE-->>UI: stream events (SSE)
    end
    EXE->>DB: final status and observability rollups
```

## 3. Backend layering

Routers parse and authorize requests and use Pydantic schemas and services; database access is
through SQLAlchemy models and sessions. Backend application settings live in `app/config.py`
(`Settings`). The app deliberately does **not** call `Base.metadata.create_all()` on startup.
By default `app/services/startup.py` gates boot on the database being at Alembic head.

```mermaid
flowchart TB
    MW["app/main.py — FastAPI app<br/>CORS · viewer role · rate limits · lifespan"]
    R["app/api — resource routers<br/>workflows · runs · repairs · knowledge · observability · platform · …"]
    S["app/schemas — Pydantic request/response models"]
    SVC["app/services — compilation, execution and domain logic"]
    M["app/db — SQLAlchemy models and sessions"]
    DB[("Postgres / SQLite")]
    AL["alembic/ — owns the schema<br/>startup gate: DB must be at head"]
    CFG["app/config.py — Settings"]

    MW --> R --> SVC --> M --> DB
    R --> S
    R --> M
    AL -.->|"migrations"| DB
    CFG -.-> MW
    CFG -.-> SVC
```

## 4. Node type system (spans both apps)

Adding or changing a node type touches a fixed set of files that must stay in sync across the two
apps. The backend registry (`node_registry.py`) is canonical and is served to the UI.

```mermaid
flowchart LR
    NT(["A node type<br/>(e.g. agent, guardrail, router)"])
    subgraph BE["Backend — backend/app/services"]
        REG["node_registry.py<br/>canonical metadata, served to the UI"]
        NH["node_handlers.py<br/>_make_*_fn execution factory"]
        CP["compiler.py<br/>wiring into the ADK Workflow"]
        GV["graph_validation.py<br/>structural rules (if any)"]
    end
    subgraph FE["Frontend — frontend/src"]
        TW["types/workflow.ts<br/>NodeType union + node data types"]
        NR["lib/node-registry.ts<br/>labels · icons · categories"]
        CN["components/canvas/nodes/*<br/>canvas renderer component"]
    end
    NT --> REG
    NT --> NH
    NT --> CP
    NT --> GV
    NT --> TW
    NT --> NR
    NT --> CN
```

The registry currently defines 31 node types across six categories:

| Category | Node types |
|---|---|
| `flow` (13) | trigger, end, input_schema, if, switch, filter, human_approval, sub_workflow, router, classifier, join, iteration, loop |
| `data` (8) | transform, set_fields, code, memory_store, memory_retrieve, kb_retrieve, json_parse, delay |
| `llm` (4) | agent, summarizer, translator, extractor |
| `tools` (2) | tool, integration |
| `quality` (2) | evaluation, guardrail |
| `annotate` (2) | note, group (neither is executable) |

`frontend/src/types/workflow.ts` mirrors all 31 in its `NodeType` union. The palette in
`frontend/src/lib/node-registry.ts` intentionally defines only 30 — `group` is a display-only frame
created from the canvas toolbar, not dragged in from the palette. `loop` repeats a template or
sub-workflow while a condition holds (capped by `maxIterations`, 1–25) with `{{iteration}}` and
`{{last_output}}` in scope; agent nodes separately accept an `outputSchema` enforced with one
repair pass.

## 5. LLM provider layer

Graph model calls use the provider layer in `app/services/llm_providers/`.
`registry.py` holds the static provider catalog; `llm_providers/__init__.py`
resolves a node's `provider` / `model` / `credentialId` / `credentialName` (plus the run's
`_user_id`) into a `ProviderModel` and dispatches it.

| Provider id | Label | Invocation path | Key source |
|---|---|---|---|
| `google` | Google Gemini | native `google-genai` (default) | `GOOGLE_API_KEY` env only |
| `openai` | OpenAI | LiteLLM | credential or `OPENAI_API_KEY` |
| `anthropic` | Anthropic | LiteLLM | credential or `ANTHROPIC_API_KEY` |
| `fireworks` | Fireworks AI | LiteLLM | credential or `FIREWORKS_AI_API_KEY` |
| `openrouter` | OpenRouter | LiteLLM (`openrouter/…`) | credential or `OPENROUTER_API_KEY` |
| `featherless` | Featherless AI | LiteLLM (OpenAI-compatible `api_base`) | credential or `FEATHERLESS_API_KEY` |
| `vercel` | Vercel AI Gateway | LiteLLM (OpenAI-compatible `api_base`) | credential or `AI_GATEWAY_API_KEY` |
| `ollama` | Ollama (local) | LiteLLM (`ollama/…`) | keyless; `OLLAMA_API_BASE` → `http://localhost:11434` |

- `build_adk_model()` returns a bare model string for Gemini and wraps every other provider in
  ADK's `LiteLlm`, so the `Runner` is unchanged.
- `generate_text()` / `generate_structured()` serve direct one-shot paths (router/classifier
  decisions, guardrail LLM checks, deferred evals, and no-tools node previews): Gemini natively,
  others via `litellm.completion` with a `json_object` retry when a provider rejects `json_schema`.
- Tool-enabled agents and their previews use native ADK loops, not the direct one-shot path.
  `maxToolIterations` defaults to 8 tool-call response batches and `tokenBudget` to 8192 reported
  prompt/completion/thinking tokens. Model results that breach a bound cannot invoke further tools.
- For keyed LiteLLM providers, a bound per-user credential wins over the environment key. Google
  is env-only and Ollama takes no credential. Only operator-configured provider URLs are
  accepted; node, credential and experiment endpoint overrides are rejected.
- `GET /api/meta/models` exposes the catalog with per-provider `configured` flags, and
  `workflow_capabilities.py` gates run creation on the provider keys a graph actually needs
  instead of always requiring `GOOGLE_API_KEY`.
- An unset or unknown provider falls back to `GEMINI_MODEL`, so existing graphs are unaffected.

Adding a provider mirrors the node-type workflow: extend `registry.py` (backend, canonical), the
credential types in `app/schemas/credential.py` if it takes a bound key, and
`frontend/src/lib/llm-providers.ts` (UI catalog kept in sync by hand).

### MCP client boundary

`mcp_client.py` uses the compatible MCP Python SDK v1 for stdio and Streamable HTTP. A named `mcp` credential stores transport configuration; migration `019_mcp_tool_cache` adds bounded public tool descriptors and discovery timestamp on that credential. Settings and the inspector use owner-scoped discovery APIs. Runtime binds the same owner ID, refreshes live schemas, and scopes initialized sessions/subprocesses to the agent node with deterministic cancellation cleanup. No live sessions are cached globally.

Stdio is explicit administrator opt-in (`MCP_STDIO_ENABLED`), executes argv without a shell, and inherits only minimal SDK environment plus configured values. HTTP requests revalidate/pin DNS, permit private hosts only through exact `MCP_ALLOWED_HOSTS`, and reject redirects/compression. Nested headers/env are encrypted and masked; remote schemas cannot fetch external references and regexes use the bounded linear subset documented in README. This is a client, not an MCP endpoint for published workflows.


## 6. Execution modes and cross-process transport

`RUN_EXECUTION_MODE=inline` (default) executes runs inside the API process. In `worker` mode a
separate `worker.py` process claims and executes runs — the API must not also start the run worker
(split-brain double-claim). Run streams and approval waits are durable, so in worker mode the API
can serve `/stream` and `/approve` for runs the worker is executing: events replay from
`run_events`, and Postgres NOTIFY wakes the API's broker across processes. SQLite does not
have the Postgres notification listener. Approval decisions update the `approval_requests` row
(waiters poll the row every second; NOTIFY is a wake-up hint). The cron scheduler, when
enabled, runs in the API lifespan in both modes.

Human Approval nodes record the wait itself in `approval_requests`: assignee, escalation timeout,
parked/approved/denied/timed_out status, resolution timestamps, and sanitized delivery failures.
The row is the durable wait truth — `wait_for_approval` anchors terminal and escalation deadlines
to `parked_at` (wall clock) and polls the row every second, so a decision committed by any process
resolves a waiter elsewhere, and a restart re-parks the node with a fresh row (deadlines restart;
the interrupted row is resolved `cancelled`). Cancellation records `cancelled`.

On park, the workflow's configured `webhook_url` receives `approval_requested`; optional
`approvalNotifications` bind Slack/email credentials by id/name, never copied integration secrets.
Email requires an SMTP-configured credential (missing SMTP is a delivery failure, not a queued send).
`approvalAssignee` names the reviewer/team. Optional positive-integer `escalationTimeoutSeconds`
sends a single `approval_escalated` reminder while still parked; it never grants approval.
The terminal deadline remains `APPROVAL_TIMEOUT_SECONDS`. Both deadlines start at park; requested
delivery completes before escalation delivery, so a slow bounded transport can delay the reminder.
Notifications cannot grant approval, and failures do not bypass the terminal timeout.

Tool references can require approval before dispatch. Human/tool reviews share one run-wide serialized gate, so parallel nodes do not overwrite the only pending review; queued/parked time does not consume the node's active timeout. Every call has its own approval UUID and argument review. `POST /api/runs/{id}/approve` requires `{ "approval_id": "<displayed-pending-UUID>", "approved": true, "comment": "..." }`. Atomic identity/parked-state checks reject stale or mismatched decisions with HTTP 409 instead of authorizing the next call.

```mermaid
flowchart TB
    subgraph inline["RUN_EXECUTION_MODE=inline (default)"]
        API1["API process<br/>create_run schedules directly"] --> EX1["executor (same process)"]
        EX1 --> BR1["local _RunEventBroker"]
        EX1 --> DB1[("Database: run_events and checkpoints")]
        DB1 -->|"replay"| BR1
    end
    subgraph workermode["RUN_EXECUTION_MODE=worker"]
        API2["API process<br/>must NOT start the run worker"] -->|"writes pending run"| DB2[("Database")]
        W["worker.py process"] -->|"claims queued runs"| DB2
        W --> EX2["executor (worker process)"]
        EX2 -->|"persists events, checkpoints and approvals"| DB2
        DB2 -->|"replay and Postgres NOTIFY"| API2
        API2 -->|"updates approval row atomically"| DB2
    end
```

**Durable runs (resume on restart).** Each node execution upserts a `run_checkpoints` row
(`started` on `node_started`, `completed` + output in the same transaction as the `NodeResult`,
`skipped` for authored pins). On boot, `recover_stale_runs` re-queues orphaned
`running`/`awaiting_approval` rows (cancelling parked approval requests so the node re-parks)
while `pending`/`queued` rows stay claimable; `resume_runs_on_boot`/`resume_max_attempts` gate
resume vs. the old fail-all behavior. `compute_resume` derives pinned outputs and the frontier
(`started` ∪ safe-ready nodes — children behind conditional edges only resume if they already
started), and `prune_graph_for_resume` rewires the trigger into the frontier. In inline mode
`resume_orphaned_runs` (lifespan) and a post-run drain in `execute_run` claim the durable
backlog via `FOR UPDATE SKIP LOCKED`; in worker mode the worker poll claims re-queued runs.
Run stream events persist to `run_events` (replay on SSE reconnect via `?after_seq=` or
`Last-Event-ID`). The executor schedules cleanup after a retention window at the end of the run;
the event log is not the long-term record of a run.

## 7. Data model (key relationships)

SQLAlchemy models live in `app/db/models.py`. The core chain is workflow → version → run →
per-node observability records. The diagram shows selected relationships, not the full schema.
Knowledge chunks belong to a workflow or to a user-owned library; the latter have
`knowledge_base_id` set and `workflow_id` null. Repair manifests freeze each validation arm's
execution inputs, and evaluation snapshots hold the comparison cases. The publish endpoint
checks release evidence for repair candidates and versions at or after an adopted repair.

```mermaid
erDiagram
    workflows ||--o{ workflow_versions : "has versions"
    workflow_versions ||--o{ workflow_runs : "is executed as"
    workflows ||--o{ workflow_memory : "persists memory"
    workflows |o--o{ knowledge_documents : "indexes workflow chunks"
    knowledge_bases |o--o{ knowledge_documents : "indexes library chunks"
    workflows ||--o| workflow_deployments : "has live deployment"
    workflow_deployments }o--|| workflow_versions : "pins published version"
    workflows ||--o{ workflow_schedules : "has cron schedules"
    workflow_schedules }o--|| workflow_versions : "pins version"
    workflow_runs ||--o{ node_results : "produces"
    workflow_runs ||--o{ llm_calls : "records"
    workflow_runs ||--o{ run_spans : "traces"
    run_spans |o--o{ run_spans : "parent span"
    workflow_runs ||--o{ run_events : "emits"
    workflow_runs ||--o{ run_checkpoints : "checkpoints"
    workflow_runs ||--o{ approval_requests : "parks for review"
    workflow_runs ||--o{ feedback : "receives"
    workflows ||--o{ datasets : "owns"
    datasets ||--o{ dataset_items : "contains"
    workflows ||--o{ experiments : "runs"
    datasets ||--o{ experiments : "feeds"
    alert_rules ||--o{ alert_events : "fires"
    workflows ||--o{ run_repairs : "has repairs"
    run_repairs ||--o{ run_repair_validations : "compares versions"
```
