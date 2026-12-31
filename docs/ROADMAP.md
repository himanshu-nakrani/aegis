# Aegis — Future Roadmap (Feature Gaps)

> **Source of truth:** derived from a mid-2026 competitive analysis of visual AI-agent
> workflow builders (n8n, Zapier, Make, Vellum, Dify, Langflow, LangGraph) cross-referenced
> against a codebase audit of Aegis. Full research report:
> `~/Documents/Visual_AI_Agent_Builders_Research_20260723/` (Markdown/HTML/PDF).
>
> This is the older parity roadmap. See [Future Plan](../FUTURE_PLAN.md) for sequencing and the
> [README](../README.md) for current product behavior.
> Re-verify competitor facts before acting — this market moves monthly.

## Framing

Aegis is already on the category's *defensible ground*: a premium glass-box run experience
(run lens, live + replay trace, per-node telemetry, waterfall), evaluation (presets, scores,
datasets, experiments), guardrails, publish/deploy (cURL/embed/MCP-spec + invoke API),
observability + cost dashboards + alerts, templates, version lifecycle, memory nodes,
`kb_retrieve` RAG, `human_approval` HITL, `sub_workflow` composition, a real integration set
(slack/discord/email/postgres/google/http/search), a scheduler, encrypted credentials, and it is
self-hostable. The competitive conclusion: the durable differentiators are the *quality of the
run/trace/eval experience, authoring depth, ship-to-prod, and deployment sovereignty* — which
Aegis already has a credible v1 of. This roadmap therefore focuses on **parity gaps that a savvy
evaluator would notice in the first five minutes**, not on chasing commoditized breadth.

Priority key: **P0** = table-stakes the app conspicuously lacks; **P1** = depth gaps vs the leaders;
**P2** = minor / opportunistic.

---

## P0 — Table-stakes gaps (highest leverage)

### P0.1 · Multi-model / multi-provider support — **SHIPPED 2026-09**
- **Status:** landed (PRs #51, #52). A provider-neutral seam (`app/services/llm_providers/`,
  LiteLLM-backed) gives per-node provider+model selection: Gemini runs natively via `google-genai`;
  OpenAI, Anthropic, Fireworks, OpenRouter, Featherless, and Vercel AI Gateway dispatch through
  LiteLLM (ADK `LiteLlm` for agents, `litellm.completion` for direct calls). Keys resolve from a
  bound encrypted credential with per-provider env fallback; `GET /api/meta/models` feeds the
  inspector's provider/model picker; `workflow_capabilities.py` gates runs on the provider keys a
  graph actually needs. Gemini remains the default — existing graphs are unaffected.
- **Remaining (SHIPPED 2026-10):** local/self-hosted models (Ollama) for data sovereignty — every one of the seven
  competitors with a local option (n8n, Dify, LangGraph) uses it for privacy positioning — and a
  first-class provider matrix in Compare mode (today providers are compared by editing nodes).
  Ollama is now a keyless LiteLLM provider (`OLLAMA_API_BASE`), and experiments accept
  `models: [{provider, model}]` with a `summary.matrix` comparison.

### P0.2 · Bidirectional MCP (client + real server) — **SHIPPED 2026-10**
- **Gap:** Aegis only produces an MCP tool **descriptor** (serialization in `deploy_descriptor.py`
  shown in the Deploy sheet). There is **no MCP client** (agents cannot consume external MCP
  servers/tools), and the "server" side is a JSON spec + HTTP `/v1/invoke`, not a live MCP protocol
  endpoint.
- **Status:** shipped. Agent nodes attach tools from MCP servers registered in Settings
  (`stdio` gated by `MCP_STDIO_ENABLED`, Streamable HTTP with DNS pinning), and published
  workflows are served as a live MCP server at `/mcp` (stateless Streamable HTTP) under
  deployment-key auth.
- **Why it matters:** the research is explicit — "MCP support has become a decisive differentiator
  in 2026," and n8n, Make, Dify, Langflow, Zapier, Vellum, and LangGraph are all bidirectional.
  MCP is also the cheapest way to neutralize the connector-breadth gap (P1.3): an MCP client lets
  agents reach any external tool without building connectors.
- **Proposed approach:** (a) **MCP client node/tool** — let an agent connect to an external MCP
  server (URL + auth), list its tools, and call them; (b) **real MCP server endpoint** — expose a
  published workflow over the MCP protocol (not just a descriptor) so external clients
  (Claude/Cursor/ChatGPT) can invoke it as a tool.
- **Effort:** M–L (new node + protocol endpoint; descriptor work already exists as a base).

---

## P1 — Depth gaps vs the leaders

### P1.1 · RAG depth (Knowledge Pipeline)
- **Gap:** `kb_retrieve` exists but is likely single-store/basic vs Dify's Knowledge Pipeline
  (document-ingestion UI, chunking strategies, **hybrid retrieval + reranking**, multimodal,
  connectors to Drive/Notion/S3).
- **Why it matters:** knowledge-grounded assistants are a primary use case; shallow retrieval
  reads as thin against Dify (the category RAG benchmark).
- **Proposed approach:** a knowledge-base management surface (ingest → chunk → embed → index),
  hybrid (vector + keyword) retrieval with a rerank step, and a couple of source connectors.
  **Confirm current depth before scoping.**
- **Effort:** M–L.
- **Status (substantially shipped 2026-10, phase 6):** user-owned knowledge libraries on
  `/knowledge` with paste/file/URL ingest, configurable chunk strategy (sentence/paragraph/fixed),
  keyword/BM25/TF-IDF/embedding/hybrid-RRF retrieval, optional LLM rerank and query rewrite,
  tag filters, a query bench, and `kb_retrieve` source-library + method overrides. Connector
  controls and multimodal capability reporting exist. Remaining: multimodal content and usable
  Drive/Notion/S3 source connectors. Drive has OAuth scaffolding but does not complete the grant
  exchange. Live Drive/Notion/S3 sync and a real media ingest were not verified: without
  authenticated ownership and encryption, all three providers stay disabled and connecting does
  not start ingestion.

### P1.2 · Evaluation rigor — online evals + CI gates
- **Status:** Custom LLM-judge rubrics, CI regression gating on eval/failure results, and
  configurable online eval sampling have shipped. Publishing a repair candidate or a version
  at or after an adopted repair requires a passing release check.
- **Why it matters:** fastest-rising axis in the research; Vellum/LangSmith lead here and n8n
  shipped native evals. Natural extension of what exists.

- **Status (2026-11-23):** quality-gated publication and human-directed repair are implemented.
  A browser repair with an invalid Gemini key saved a reviewed instruction as an unpublished
  candidate, ran paired validation, and adopted it only as an unvalidated draft. The experiment
  was inconclusive (`run_not_terminal`, no scores). That is not a measured repair, and nothing
  was published.

- **Verification (2026-11-23):** SQLite and Postgres 16 + pgvector migrations upgraded,
  downgraded `039` to `038`, and re-upgraded. A declarative community package was published
  and installed in the browser. A PNG upload reached Gemini and failed closed on an invalid
  key, creating no documents. Drive, Notion, and S3 were not live-synced.

### P1.3 · Durable execution / run resilience
- **Status:** Shipped. Runs checkpoint completed node outputs, can resume after a restart,
  and can execute in a dedicated worker. This does not provide exactly-once external side effects.
- **Why it matters:** LangGraph's durable execution (checkpoint at every node, resume exactly where
  it left off) is *the* production-grade differentiator for long-running agents.

### P1.4 · Connector breadth (lean on MCP + HTTP, add a few first-class)
- **Gap:** ~a dozen native integrations + generic HTTP, vs 1,965 (n8n) → 9,000 (Zapier).
- **Why it matters:** breadth is a real incumbent moat — but the research's own conclusion is that
  **MCP + HTTP is the answer**, not building 500 connectors. This is why P0.2 outranks this item.
- **Proposed approach:** after MCP client lands, add a handful of high-value first-class connectors
  with OAuth credential UX (e.g., Notion, Google Drive, HTTP/GraphQL polish); otherwise defer to MCP.
- **Effort:** S per connector; ongoing.

---

## P2 — Minor / opportunistic

- **Multi-agent orchestration patterns** — first-class supervisor/agent-as-tool UX (have
  `sub_workflow` composition today, not opinionated orchestration). *S–M.*
- **Prompt playground across providers** — ~~blocked by P0.1~~ shipped (`/playground`, ephemeral
  multi-model runs persisted as recent runs). *S.*
- **Built-in data tables / stores** — for stateful workflows (cf. Zapier Tables, Make data stores).
  Have `memory_store`/`memory_retrieve`; a durable long-term store/table is the gap. *M.*
- **Plugin / community-node ecosystem** — templates exist; a marketplace (Dify/n8n style) is a
  large investment and low priority for a solo product. *L, deprioritized.*

---

## Deliberately out of scope (not gaps)

Per the MVP2 scope decisions, these are intentional omissions, **not** oversights, and should not
count against the product: collaboration/teams, RBAC, SSO/SCIM, workspaces / multi-tenant, and
monetization / pricing UI.

---

## Suggested sequencing

1. ~~**P0.2 MCP client+server**~~ — shipped 2026-10 (was the gap a savvy evaluator noticed
   first). MCP unblocked the P2 prompt-playground and reduces the pressure on P1.4 connector breadth.
2. Remaining **P1.1 RAG depth** (source connectors, multimodal).
3. P1.4 / P2 as opportunistic follow-ons.

---

## Future scope — approval semantics (noted 2026-12-29)

Ideas worth adopting, seen in Charter (open-source, self-hosted Dify alternative,
Show HN 2026-12-28). Aegis already has database-backed approval gates; these sharpen
the semantics rather than adding a new surface:

- **Shadow mode for new workflows/versions** — a newly published version proposes
  actions without executing side effects, so operators can inspect proposed tool
  calls, costs and traces before granting it write access. Release is an explicit
  promotion step, mirroring the existing Drafts → In review → Live lifecycle.
- **Exact-action approvals** — an approval binds to the exact action (tool, arguments,
  target) that was shown; if anything changes, approval is void and must be re-granted.
  Closes the gap where a human approves a plan and the agent executes a modified version.
- **Hard run budgets** — per-workflow caps on steps, tool calls, tokens, wall-clock
  time and runs/day. On hitting a cap, finish the current job then stop; a manual
  kill switch halts immediately. Complements existing cost breakdown with enforcement.
- **Explicit scope declaration** — `duties` / `not_duties` style fields on a workflow
  version, checked by guardrails before execution, so intended scope is reviewable
  alongside the graph rather than implicit in prompts.
- **Agents-as-code export** — a versioned, git-friendly package format (YAML manifest:
  duties, model class, budgets, graph) so a workflow can be reviewed, diffed and
  tested like code, complementing the visual canvas rather than replacing it.

---

## Future scope — 2027 bets (research 2026-12-29)

Ranked by interview signal × solo-buildable × differentiation. Landscape note:
Flowise is dead (archived Aug 2026); n8n/Dify/Langflow consolidated the canvas
market — do not compete on nodes/integrations. Win on the safety/eval plane.

1. **MCP security gateway** — SHA-256 tool-schema/description pinning + rug-pull
   diff alerts, unpinned-server warnings, per-tool allowlists + argument
   validation, secret/PII egress scan, session taint (untrusted tool output
   cannot trigger exfiltration tools), audit log. MCP tool-poisoning is
   unowned by incumbents; demoable attack → block.
2. **Trajectory evals** — tool-selection/argument correctness, plan adherence,
   step grounding, loop/retry detection; judge calibration vs human labels;
   failure localisation (which step/field failed). Extends existing evals + CI gate.
3. **Exact-action approvals + shadow mode, rigorously** — see approval-semantics
   section above; approval bound to hash(tool, args, context, policy version),
   shadow runs simulate side-effects and diff vs live.
4. **Replay / fork / time-travel** — fork a run at step N with edited prompt or
   tool result, compare cost/quality; deterministic replay of recorded outputs
   for regression.
5. **Agents-as-code export/import + duties as enforceable policy** — git package
   (graph, duties/not_duties compiled to tool allowlists/data-scope/approval
   triggers, eval suite, budgets), PR diff view, CI eval gate on package change.
6. **Red-team suite** — injection / tool-poisoning / PII-exfil scenarios as a CI
   eval pack with an ASR dashboard; publish the numbers.
7. **Durable semantics** — idempotency keys per tool call, compensation/undo,
   exactly-once effect (not execution), kill-worker-mid-run chaos test.
8. **OTel GenAI export/import + A2A surface** — interop over rebuilding
   observability; publish as Agent Card with the same approval/budget policy.

Sequencing: Q1 2027 safety plane (1+3+budgets) with attack demos; Q2 trajectory
evals + replay + red-team with a published benchmark. Each release: blog + demo + numbers.

**Stop:** more canvas nodes, model providers, SaaS integrations, general
observability UI, prompt-playground clones, swarm demos, SSO/multi-tenancy/billing.

### From GenAI project specs (2026-12-29)

**Spec 06 — AI software engineering agent → Aegis verification design (not a coding agent):**
- Pinned-task semantics: record base revision, allowed scope, budget; a changed base
  invalidates publication approval (exact-action approval applied to diffs/artifacts).
- Reproduce-first: no patch/action without a failing reproduction or evidence record;
  "cannot reproduce" is a first-class outcome with evidence attached.
- Independent grader: clean runner applies the change to the pinned base and runs the
  trusted suite; the agent cannot edit the grading harness, weaken tests, or skip checks.
- Bounded attempts: max attempts / files / lines / time; abort repeated identical patches;
  separate model failure, test failure, flaky test, runner failure, cancellation.
- Review-before-export: diff + costs + failing tests + limitations shown; export is
  revision-bound approval, never auto-merge/deploy.
- Live test case: OpenRoleKB nightly eval (runner crashes, empty report) as the
  reproduction/grader fixture.
