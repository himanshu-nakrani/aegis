#!/usr/bin/env python3
"""Write the static documentation pages in this directory.

Edit the page bodies here, then run `python3 site/render.py` from the
repository root (or `python3 render.py` from this directory). The Code of
Conduct page is rendered from ../CODE_OF_CONDUCT.md so the site and the
repository file stay the same text.

`python3 site/render.py --check` exits 1 when generated HTML is stale.
"""

from __future__ import annotations

import html
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
CONDUCT = REPO / "CODE_OF_CONDUCT.md"

# Root-relative paths. Netlify serves 404.html at the missing URL, so a
# relative href such as assets/site.css would resolve under /old/ when the
# missing path is /old/page.
NAV = (
    ("/", "Overview"),
    ("/getting-started.html", "Start"),
    ("/architecture.html", "Architecture"),
    ("/operate.html", "Operate"),
    ("/contributing.html", "Contributing"),
    ("/code-of-conduct.html", "Code of Conduct"),
)

REPO_URL = "https://github.com/himanshu-nakrani/aegis"
NETLIFY_URL = "https://www.netlify.com"


def site_path(filename: str) -> str:
    if filename == "index.html":
        return "/"
    return f"/{filename}"

THEME_BOOT = """<script>
(function () {
  try {
    var stored = localStorage.getItem("aegis-docs-theme");
    var theme = stored === "light" || stored === "dark"
      ? stored
      : (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    document.documentElement.dataset.theme = theme;
  } catch (e) {
    document.documentElement.dataset.theme = "dark";
  }
})();
</script>"""

THEME_TOGGLE = """<script>
(function () {
  var button = document.getElementById("theme-toggle");
  if (!button) return;
  function label(theme) {
    button.textContent = theme === "light" ? "Dark theme" : "Light theme";
  }
  label(document.documentElement.dataset.theme || "dark");
  button.addEventListener("click", function () {
    var next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("aegis-docs-theme", next); } catch (e) {}
    label(next);
  });
})();
</script>"""


def inline(text: str) -> str:
    escaped = html.escape(text, quote=False)
    escaped = re.sub(
        r"\[([^\]]+)\]\(([^)]+)\)",
        lambda match: (
            f'<a href="{html.escape(match.group(2), quote=True)}">{match.group(1)}</a>'
        ),
        escaped,
    )
    escaped = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", escaped)
    escaped = re.sub(r"`([^`]+)`", r"<code>\1</code>", escaped)
    return escaped


def markdown_to_html(source: str) -> str:
    """Render the small markdown subset used by CODE_OF_CONDUCT.md."""
    lines = source.replace("\r\n", "\n").split("\n")
    blocks: list[str] = []
    index = 0
    while index < len(lines):
        line = lines[index]
        if not line.strip():
            index += 1
            continue
        if line.startswith("#"):
            level = len(line) - len(line.lstrip("#"))
            if level < 1 or level > 3 or not line[level : level + 1].isspace():
                raise SystemExit(f"Unsupported heading: {line}")
            blocks.append(f"<h{level}>{inline(line[level:].strip())}</h{level}>")
            index += 1
            continue
        if line.startswith("* "):
            items: list[str] = []
            while index < len(lines) and lines[index].startswith("* "):
                item = lines[index][2:].strip()
                index += 1
                while index < len(lines) and lines[index].startswith("  "):
                    item += " " + lines[index].strip()
                    index += 1
                items.append(f"<li>{inline(item)}</li>")
            blocks.append("<ul>\n" + "\n".join(items) + "\n</ul>")
            continue
        paragraph = [line.strip()]
        index += 1
        while index < len(lines) and lines[index].strip() and not lines[index].startswith(("#", "* ")):
            paragraph.append(lines[index].strip())
            index += 1
        blocks.append(f"<p>{inline(' '.join(paragraph))}</p>")
    return "\n".join(blocks)


def conduct_body() -> str:
    rendered = markdown_to_html(CONDUCT.read_text(encoding="utf-8"))
    note = (
        '<p class="note">This is the project Code of Conduct. The same text is '
        f'<a href="{REPO_URL}/blob/main/CODE_OF_CONDUCT.md">CODE_OF_CONDUCT.md</a> '
        "in the repository root, which is the copy GitHub shows on the community profile.</p>"
    )
    return note + "\n" + rendered


def pager(prev: tuple[str, str] | None, nxt: tuple[str, str] | None) -> str:
    left = f'<a href="{prev[0]}">{html.escape(prev[1])}</a>' if prev else "<span></span>"
    right = f'<a href="{nxt[0]}">{html.escape(nxt[1])}</a>' if nxt else "<span></span>"
    return f'<nav class="pager" aria-label="Documents">{left}{right}</nav>'


PAGES: list[dict[str, object]] = [
    {
        "file": "index.html",
        "title": "Aegis",
        "document_title": "Aegis — Visual agent workbench",
        "description": "Aegis is an open-source visual workbench for agent workflows, with guardrails, evals, and operations built in.",
        "wide": True,
        "heading": False,
        "body": f"""
<p class="eyebrow">Visual agent workbench</p>
<h1>Design agents you can operate.</h1>
<p class="lede">Aegis is an instrument for agent workflows. Compose nodes on a canvas, run them against real inputs, measure quality, and triage what ships.</p>
<div class="actions">
  <a class="button" href="/getting-started.html">Get started</a>
  <a class="button button-quiet" href="{REPO_URL}">Repository</a>
</div>

<h2>The loop</h2>
<ol class="steps">
  <li><strong>Author.</strong> A React Flow canvas of agents, tools, routers, joins, code, loops, integrations, and knowledge retrieval. Each node chooses a provider and model. A versioned prompt registry and user-owned knowledge libraries sit beside the graph.</li>
  <li><strong>Harden.</strong> Guardrail policies cover deterministic rules, Presidio PII, prompt injection, an LLM classifier, and pre-execution tool-call caps.</li>
  <li><strong>Grade.</strong> Multi-dimension evals, pass thresholds, retrieval metrics, and experiments across models and datasets. Agent nodes can enforce an output schema with one repair pass.</li>
  <li><strong>Operate.</strong> Live triage, failure clusters, trace search, an annotation queue, and OpenTelemetry or LangSmith export.</li>
  <li><strong>Ship.</strong> Publish a version and invoke it with a scoped key, a signed webhook, hosted chat, or as an MCP server. Checkpoints survive process restarts.</li>
</ol>

<h2>On the canvas</h2>
<div class="grid">
  <article class="card" style="--swatch: var(--cat-llm)">
    <h3>Build</h3>
    <p>Graph canvas, templates, versions, prompt registry, knowledge libraries, and a multi-model playground.</p>
  </article>
  <article class="card" style="--swatch: var(--active)">
    <h3>Run</h3>
    <p>Inline or worker execution, durable checkpoints, database-backed approval gates, webhooks, cron, and MCP.</p>
  </article>
  <article class="card" style="--swatch: var(--cat-quality)">
    <h3>Quality</h3>
    <p>Guardrail policies, eval presets, a CI regression gate, and an annotation queue for human labels.</p>
  </article>
  <article class="card" style="--swatch: var(--cat-data)">
    <h3>Operate</h3>
    <p>Live runs, failure clusters, trace search, cost breakdowns, and OTLP or LangSmith export.</p>
  </article>
</div>

<h2>Stack</h2>
<p>The workbench UI is Next.js 14, React Flow, and TanStack Query. The API is FastAPI, SQLAlchemy, and Alembic. Google ADK 2.11 runs the graph: Gemini natively, and OpenAI, Anthropic, Fireworks, OpenRouter, Featherless, Vercel AI Gateway, and Ollama through LiteLLM. Production data lives in Postgres. Tests use SQLite.</p>
<p>These pages document that project. They do not run the workbench. Setup is on <a href="/getting-started.html">Start</a>, the runtime is on <a href="/architecture.html">Architecture</a>, and publishing a workflow is on <a href="/operate.html">Operate</a>.</p>

<h2>Community</h2>
<div class="callout">
  <p>Aegis is <a href="{REPO_URL}/blob/main/LICENSE">MIT-licensed</a> open source. Issues, pull requests, and this site are covered by the <a href="/code-of-conduct.html">Code of Conduct</a>. The same document is <a href="{REPO_URL}/blob/main/CODE_OF_CONDUCT.md">CODE_OF_CONDUCT.md</a> at the root of the repository.</p>
  <p><a href="/contributing.html">How to contribute</a>. <a href="{NETLIFY_URL}">This site is powered by Netlify</a>.</p>
</div>
""",
    },
    {
        "file": "getting-started.html",
        "title": "Get started",
        "description": "Clone Aegis, start Postgres, and run the FastAPI backend and Next.js workbench locally.",
        "prev": ("/", "Overview"),
        "next": ("/architecture.html", "Architecture"),
        "body": f"""
<p>You need Node 20 or newer and Python 3.12 or newer. Docker is optional for the Compose Postgres setup. Features that use Gemini, the default provider, need a <a href="https://ai.google.dev/">Google API key</a>. Other providers are chosen per node.</p>

<h2>Clone and configure</h2>
<pre><code>git clone {REPO_URL}.git
cd aegis
cp .env.example .env</code></pre>
<p>Set <code>GOOGLE_API_KEY</code> if you use Gemini. The copied example already sets <code>DATABASE_URL</code> to SQLite. To use the Compose Postgres instead, set <code>DATABASE_URL=postgresql://aegis:aegis@localhost:5432/aegis</code>. Leave the SQLite URL when you are not running Postgres.</p>

<h2>Database (optional Postgres)</h2>
<pre><code>docker compose up -d postgres</code></pre>
<p>Compose publishes Postgres at <code>postgresql://aegis:aegis@localhost:5432/aegis</code>. The API uses that database only after <code>DATABASE_URL</code> points there. Starting the container does not change the SQLite URL in <code>.env</code>.</p>

<h2>Backend</h2>
<p>The API listens on <a href="http://127.0.0.1:8000">http://127.0.0.1:8000</a>.</p>
<pre><code>cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python -m app.services.code_runtime --fetch
alembic upgrade head
uvicorn app.main:app --reload --port 8000</code></pre>
<p><code>code_runtime --fetch</code> provisions the pinned CPython-on-WASI runtime used by Code nodes. The fetch checks a SHA-256 before it installs anything. Docker builds and backend CI do this themselves.</p>

<h2>Frontend</h2>
<p>In another terminal, start the workbench from the repository root. It listens on <a href="http://localhost:3000">http://localhost:3000</a>.</p>
<pre><code>cd frontend
cp .env.local.example .env.local
npm install && npm run dev</code></pre>
<p><code>frontend/.env.local</code> needs <code>NEXT_PUBLIC_API_URL=http://localhost:8000</code>. The example file already sets that.</p>

<h2>Health</h2>
<pre><code>curl -s http://127.0.0.1:8000/health</code></pre>
<p>A healthy process reports <code>status</code> ok and <code>database_ok</code> true. Interactive API docs are at <a href="http://127.0.0.1:8000/docs">http://127.0.0.1:8000/docs</a> while the backend is running.</p>

<h2>Tests</h2>
<pre><code>( cd backend && source .venv/bin/activate && DATABASE_URL=sqlite:///./test.db GOOGLE_API_KEY=test-key python -m pytest -q )</code></pre>
<pre><code>( cd frontend && npm run typecheck && npm run lint && npm run build )</code></pre>
<p>Run each block from the repository root. The parentheses keep <code>cd</code> from sticking, so the frontend command does not look for <code>backend/frontend</code>. SQLite and a fake Google key are enough. The suite does not call a live model.</p>
""",
    },
    {
        "file": "architecture.html",
        "title": "Architecture",
        "description": "How an Aegis workflow run moves from the canvas through validation, compilation, and the Google ADK executor.",
        "prev": ("/getting-started.html", "Get started"),
        "next": ("/operate.html", "Operate"),
        "body": f"""
<p>Two applications share this repository. <code>frontend/</code> is the Next.js workbench. <code>backend/</code> is the FastAPI API, the worker, and Alembic migrations. The browser never calls a model provider and never opens the database. Workbench API calls go through the typed client in <code>frontend/src/lib/api.ts</code>. Hosted chat posts to the Next.js handlers at <code>/api/chat/session</code> and <code>/api/chat/invoke</code>. Server-sent events are proxied by the handlers under <code>src/app/api/*/stream/</code>.</p>
<p>Diagrams and the table-level data model live in <a href="{REPO_URL}/blob/main/docs/architecture.md">docs/architecture.md</a>. This page is the map. That file is the detail.</p>

<h2>Run pipeline</h2>
<p>Graphs are stored as JSON (<code>nodes</code> and <code>edges</code>). A run passes through three services:</p>
<ol class="steps">
  <li><strong>Validate.</strong> <code>app/services/graph_validation.py</code> requires a directed acyclic graph from Trigger to End, with no orphan edges. Save and compile both refuse a graph that fails.</li>
  <li><strong>Compile.</strong> <code>compile_workflow()</code> in <code>app/services/compiler.py</code> turns the JSON into a Google ADK workflow. Non-LLM node behavior comes from <code>_make_*_fn</code> factories. Most of those factories are in <code>node_handlers.py</code>. Calculator, search, guardrail, and passthrough factories are in <code>compiler.py</code>.</li>
  <li><strong>Execute.</strong> <code>app/services/executor.py</code> runs that workflow, writes each event to <code>run_events</code> with a per-run sequence, and fans the stream out to subscribers. Guardrail and eval thresholds are applied here, and observability rollups are recorded here.</li>
</ol>

<h2>Model providers</h2>
<p>Graph model calls use <code>app/services/llm_providers/</code>. A node's provider, model, and optional credential resolve to one provider model. The catalog in <code>registry.py</code> is canonical.</p>
<div class="table-wrap">
<table>
  <thead>
    <tr><th>Provider</th><th>Path</th><th>Key</th></tr>
  </thead>
  <tbody>
    <tr><td>Google Gemini</td><td>Native google-genai</td><td><code>GOOGLE_API_KEY</code></td></tr>
    <tr><td>OpenAI</td><td>LiteLLM</td><td>Bound credential or <code>OPENAI_API_KEY</code></td></tr>
    <tr><td>Anthropic</td><td>LiteLLM</td><td>Bound credential or <code>ANTHROPIC_API_KEY</code></td></tr>
    <tr><td>Fireworks</td><td>LiteLLM</td><td>Bound credential or <code>FIREWORKS_AI_API_KEY</code></td></tr>
    <tr><td>OpenRouter</td><td>LiteLLM</td><td>Bound credential or <code>OPENROUTER_API_KEY</code></td></tr>
    <tr><td>Featherless</td><td>LiteLLM, OpenAI-compatible</td><td>Bound credential or <code>FEATHERLESS_API_KEY</code></td></tr>
    <tr><td>Vercel AI Gateway</td><td>LiteLLM, OpenAI-compatible</td><td>Bound credential or <code>AI_GATEWAY_API_KEY</code></td></tr>
    <tr><td>Ollama</td><td>LiteLLM, keyless</td><td><code>OLLAMA_API_BASE</code>, then <code>http://localhost:11434</code>. A node <code>apiBase</code> is rejected.</td></tr>
  </tbody>
</table>
</div>
<p>For keyed LiteLLM providers, a bound credential wins over the environment variable. Google is environment-only and Ollama is keyless. Credential secrets are Fernet-encrypted only when <code>APP_ENCRYPTION_KEY</code> is a valid Fernet key. With a missing or invalid key, general credential storage falls back to plaintext and logs a warning.</p>

<h2>Execution modes</h2>
<p><code>RUN_EXECUTION_MODE=inline</code> (the default) runs the graph in the API process. <code>worker</code> mode moves execution to a separate <code>worker.py</code> process. In that mode the API must not also start the run worker, or two processes can claim the same run.</p>
<p><code>/stream</code> replays <code>run_events</code> and can resume with <code>?after_seq=</code>. Postgres <code>LISTEN</code>/<code>NOTIFY</code> wakes the API broker for events from other processes; SQLite has no notification listener. <code>/approve</code> is a compare-and-swap on the <code>approval_requests</code> row. The executor polls that row once a second, so the decision does not depend on a notification.</p>
<p>Boot-time recovery re-queues <code>running</code> and <code>awaiting_approval</code> orphans and resumes them from <code>run_checkpoints</code>, bounded by <code>RESUME_RUNS_ON_BOOT</code> and <code>RESUME_MAX_ATTEMPTS</code>.</p>

<h2>Where code lives</h2>
<div class="table-wrap">
<table>
  <thead><tr><th>Path</th><th>Role</th></tr></thead>
  <tbody>
    <tr><td><code>backend/app/api/</code></td><td>One router per resource</td></tr>
    <tr><td><code>backend/app/services/</code></td><td>Validation, compiler, executor, providers, guardrails, knowledge</td></tr>
    <tr><td><code>backend/app/db/models.py</code></td><td>SQLAlchemy models</td></tr>
    <tr><td><code>backend/alembic/</code></td><td>Schema. The app does not call <code>create_all()</code> on startup</td></tr>
    <tr><td><code>frontend/src/components/canvas/</code></td><td>React Flow canvas, nodes, inspector, run chrome</td></tr>
    <tr><td><code>cli/</code></td><td>Stdlib <code>aegis gate</code> command for CI regression checks</td></tr>
  </tbody>
</table>
</div>
""",
    },
    {
        "file": "operate.html",
        "title": "Operate",
        "description": "Publish an Aegis workflow, invoke it, and run the API, worker, and database in production.",
        "prev": ("/architecture.html", "Architecture"),
        "next": ("/contributing.html", "Contributing"),
        "body": f"""
<p>The workbench is the place you author and grade a graph. This page is what happens after a version is good enough to call from outside.</p>

<h2>Surfaces</h2>
<div class="table-wrap">
<table>
  <thead><tr><th>Area</th><th>What you use it for</th></tr></thead>
  <tbody>
    <tr><td>Workflows</td><td>Library, canvas, versions, and the run deck</td></tr>
    <tr><td>Templates</td><td>Starter graphs you clone into the workspace</td></tr>
    <tr><td>Observability</td><td>Live stream, regressions, failure clusters, trace search, costs, annotation</td></tr>
    <tr><td>Guardrails</td><td>Rules, PII, prompt injection, classifier, tool-call caps</td></tr>
    <tr><td>Prompts and playground</td><td>Versioned instructions, and an ephemeral run against one or more models</td></tr>
    <tr><td>Knowledge</td><td>Libraries ingested from paste, file, or a public URL, then retrieved from a node. Google Drive connection setup does not yet complete authorization or sync documents.</td></tr>
    <tr><td>Credentials</td><td>Provider keys and Slack, Discord, email, Postgres, and MCP server registrations</td></tr>
  </tbody>
</table>
</div>

<h2>Publish and invoke</h2>
<p>Publish promotes a version to the live deployment. From the canvas, Deploy details issues a scoped invoke key, a webhook signing secret, or a chat token. Each value is shown once. Issuing again rotates it. Publishing another version revokes the credentials already issued.</p>
<p>For a repair candidate or a version at or after an adopted repair, run a release check from <strong>Fix this run</strong> before publishing. The check must pass and match the current draft, baseline publication, and dependencies. If you edit the draft afterwards, check it again. Agent, router and classifier steps on Gemini Flash run within a token limit; for integration, HTTP and approval steps, supply recorded responses on the repair page. Provide its <code>release_check_id</code> to the publish endpoint. The general CI regression gate is separate.</p>
<p>Callers use <code>POST /v1/workflows/{{id}}/invoke</code> or <code>POST /v1/invoke</code>. Signed webhooks arrive at <code>POST /v1/webhooks/{{workflow_id}}</code>. The hosted chat UI exchanges a token at <code>/api/chat/session</code>, which sets the HTTP-only cookie, and calls <code>/api/chat/invoke</code>. A direct API caller gets a JSON <code>session_token</code> from <code>POST /v1/chat/session</code> and sends it as <code>X-Aegis-Chat-Session</code> to <code>POST /v1/chat/invoke</code>. Published workflows are also MCP tools at <code>/mcp</code>. The signature string and nonce rules are specified in the <a href="{REPO_URL}#published-invocation-credentials-and-hosted-chat">repository README</a>.</p>
<p>Account <code>X-Aegis-API-Key</code> authenticates management routes. It does not invoke a deployment.</p>

<h2>Approvals and restarts</h2>
<p>Human-approval nodes and tool-review gates park on a row in <code>approval_requests</code>. <code>POST /api/runs/{{id}}/approve</code> must name that row's <code>approval_id</code>. A stale id returns HTTP 409. A restart cancels the parked row and the recovered run parks again with a new one. Completed node outputs stay in <code>run_checkpoints</code>, so resume does not re-run them. Side effects outside the database still need to be idempotent. A crash before the checkpoint commits can run that node again.</p>

<h2>Production processes</h2>
<div class="table-wrap">
<table>
  <thead><tr><th>Piece</th><th>Typical host</th></tr></thead>
  <tbody>
    <tr><td>Workbench UI</td><td>Vercel, with <code>frontend/</code> as the project root</td></tr>
    <tr><td>API</td><td>The <code>backend</code> image on Cloud Run, Railway, Fly, or any container host</td></tr>
    <tr><td>Worker</td><td>A second container running <code>python worker.py</code> when <code>RUN_EXECUTION_MODE=worker</code></td></tr>
    <tr><td>Database</td><td>Postgres 16 or newer. <code>pgvector</code> is the recommended vector index</td></tr>
    <tr><td>These pages</td><td>Netlify, from the <code>site/</code> directory. See below</td></tr>
  </tbody>
</table>
</div>
<pre><code>cd backend && docker build -t aegis-backend .
docker run --rm --env-file ../.env aegis-backend alembic upgrade head
docker run -p 8000:8000 --env-file ../.env aegis-backend</code></pre>
<p>Set <code>DATABASE_URL</code> to a database reachable from the containers before running these commands.</p>
<p>Before you point traffic at the API:</p>
<ul>
  <li>Set a production <code>DATABASE_URL</code> and credentials for the model providers you use (including <code>GOOGLE_API_KEY</code> for Gemini).</li>
  <li>Run <code>alembic upgrade head</code>.</li>
  <li>Set <code>AUTH_ENABLED=true</code> and a strong <code>AEGIS_API_KEY</code>.</li>
  <li>Set <code>DEPLOYMENT_ENVIRONMENT=production</code> so an unavailable safety judge fails closed, and configure a usable key for every judge provider those workflows select.</li>
  <li>Set a valid Fernet <code>APP_ENCRYPTION_KEY</code> before storing credentials or issuing webhook secrets. A missing or invalid key stores those secrets in plaintext.</li>
  <li>Lock <code>CORS_ORIGINS</code> to the workbench origin.</li>
</ul>

<h2>This documentation site</h2>
<p>The pages you are reading are static files in <code>site/</code>. <a href="{REPO_URL}/blob/main/netlify.toml"><code>netlify.toml</code></a> publishes that directory and does not run a build. In the Netlify site settings, leave the base directory empty so the root config is used. Regenerate the HTML after editing copy with <code>python3 site/render.py</code>.</p>
<p>The workbench UI and the API are separate deploys. Publishing this site does not start them.</p>
""",
    },
    {
        "file": "contributing.html",
        "title": "Contributing",
        "description": "How to report an issue, propose a change, and regenerate the Aegis documentation site.",
        "prev": ("/operate.html", "Operate"),
        "next": ("/code-of-conduct.html", "Code of Conduct"),
        "body": f"""
<p>Questions, bug reports, and pull requests are welcome. Read the <a href="/code-of-conduct.html">Code of Conduct</a> first. The repository copy is <a href="{REPO_URL}/blob/main/CONTRIBUTING.md">CONTRIBUTING.md</a>.</p>

<h2>Where to write</h2>
<ul>
  <li>Bugs and ideas go to <a href="{REPO_URL}/issues">GitHub issues</a>.</li>
  <li>Security vulnerabilities go to a <a href="{REPO_URL}/security/advisories/new">private security advisory</a>.</li>
  <li>Code of Conduct reports use that same private form, because the project has no separate private address. Start the title with <code>Code of Conduct</code> so it is not handled as a vulnerability.</li>
</ul>
<p>The runtime threat model is in <a href="{REPO_URL}/blob/main/SECURITY_MODEL.md">SECURITY_MODEL.md</a>. It describes boundaries. It is not the reporting form.</p>

<h2>A change</h2>
<ol class="steps">
  <li>Branch from <code>main</code>.</li>
  <li>Keep the pull request small enough to review in one sitting.</li>
  <li>Say why the change exists, not only which files moved.</li>
  <li>Match the commit style already in history: <code>feat(canvas):</code>, <code>fix(ui):</code>, <code>docs:</code>.</li>
</ol>
<p>From <code>backend/</code>, with the virtualenv active:</p>
<pre><code>python -m app.services.code_runtime --fetch
DATABASE_URL=sqlite:///./test.db GOOGLE_API_KEY=test-key python -m pytest -q</code></pre>
<p>From <code>frontend/</code>:</p>
<pre><code>npm run typecheck && npm run lint && NEXT_PUBLIC_API_URL=http://localhost:8000 npm run build</code></pre>
<p>Schema changes are Alembic revisions in <code>backend/alembic/</code>. Keep the numbered sequence. The API refuses to boot when the database is behind head, and it does not create tables itself.</p>

<h2>A new node type</h2>
<p>Node types are declared twice and have to move together.</p>
<ul>
  <li>Backend: <code>node_registry.py</code>, <code>node_handlers.py</code>, <code>compiler.py</code>, and <code>graph_validation.py</code> when the node has structural rules.</li>
  <li>Frontend: <code>src/types/workflow.ts</code>, <code>src/lib/node-registry.ts</code>, and a component under <code>src/components/canvas/nodes/</code>.</li>
</ul>

<h2>These pages</h2>
<p>Edit <code>site/render.py</code> (and <code>CODE_OF_CONDUCT.md</code> for the conduct page), then run <code>python3 site/render.py</code> and commit the HTML with the generator. CI runs <code>python3 site/render.py --check</code>.</p>
""",
    },
    {
        "file": "code-of-conduct.html",
        "title": "Code of Conduct",
        "description": "Contributor Covenant Code of Conduct for the Aegis project.",
        "heading": False,
        "prev": ("/contributing.html", "Contributing"),
        "body": conduct_body,
    },
    {
        "file": "404.html",
        "title": "Page not found",
        "description": "That path is not part of the Aegis documentation.",
        "nav": None,
        "body": """
<p>That path is not part of the Aegis documentation.</p>
<p><a class="button" href="/">Back to the overview</a></p>
""",
    },
]


def brand() -> str:
    return """<a class="brand" href="/">
      <svg width="18" height="18" viewBox="0 0 32 32" aria-hidden="true">
        <path d="M16 4.5 26 8.6V16.4C26 22.2 16 28 16 28S6 22.2 6 16.4V8.6Z" fill="none" stroke="currentColor" stroke-width="1.6"/>
        <path d="M16 12v8" stroke="var(--active)" stroke-width="1.6"/>
      </svg>
      Aegis
    </a>"""


def navigation(current: str | None) -> str:
    links = []
    for href, label in NAV:
        current_attr = ' aria-current="page"' if href == current else ""
        links.append(f'<a href="{href}"{current_attr}>{html.escape(label)}</a>')
    return (
        '<nav class="nav" aria-label="Documentation">\n      '
        + "\n      ".join(links)
        + "\n    </nav>"
    )


def render_page(page: dict[str, object]) -> str:
    filename = str(page["file"])
    title = str(page["title"])
    document_title = str(page.get("document_title") or f"{title} · Aegis")
    description = str(page["description"])
    body = page["body"]
    body_html = body() if callable(body) else str(body).strip()
    main_class = ' class="wide"' if page.get("wide") else ""
    heading = f"\n  <h1>{html.escape(title)}</h1>" if page.get("heading", True) else ""
    prev = page.get("prev")
    nxt = page.get("next")
    pager_html = ""
    if prev or nxt:
        pager_html = "\n  " + pager(prev if isinstance(prev, tuple) else None, nxt if isinstance(nxt, tuple) else None)
    nav_current = site_path(filename) if page.get("nav", filename) else None
    return f"""<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{html.escape(document_title)}</title>
  <meta name="description" content="{html.escape(description, quote=True)}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  {THEME_BOOT}
  <link rel="stylesheet" href="/assets/site.css">
</head>
<body>
  <a class="skip" href="#content">Skip to content</a>
  <header class="top">
    {brand()}
    <div class="tools">
      {navigation(nav_current)}
      <button type="button" class="theme" id="theme-toggle">Light theme</button>
    </div>
  </header>
  <main id="content"{main_class}>
  {heading}
  {body_html}{pager_html}
  </main>
  <footer class="colophon">
    <div>Aegis · <a href="{REPO_URL}/blob/main/LICENSE">MIT</a> · <a href="/code-of-conduct.html">Code of Conduct</a></div>
    <div><a class="powered" href="{NETLIFY_URL}">This site is powered by Netlify</a></div>
  </footer>
  {THEME_TOGGLE}
</body>
</html>
"""


def write_pages() -> dict[str, str]:
    rendered: dict[str, str] = {}
    for page in PAGES:
        filename = str(page["file"])
        text = render_page(page)
        if "This site is powered by Netlify" not in text:
            raise SystemExit(f"{filename} is missing the Netlify attribution")
        if 'href="https://www.netlify.com"' not in text:
            raise SystemExit(f"{filename} is missing the Netlify home-page link")
        if 'href="/code-of-conduct.html"' not in text:
            raise SystemExit(f"{filename} is missing the Code of Conduct link")
        if 'href="assets/' in text or 'href="favicon.svg"' in text:
            raise SystemExit(f"{filename} still has a relative asset URL")
        rendered[filename] = text
    conduct = rendered["code-of-conduct.html"]
    for phrase in ("Our Pledge", "Enforcement Guidelines", "Contributor Covenant"):
        if phrase not in conduct:
            raise SystemExit(f"Code of Conduct page is missing {phrase}")
    return rendered


def main(argv: list[str]) -> int:
    rendered = write_pages()
    check = "--check" in argv
    stale: list[str] = []
    for filename, text in rendered.items():
        path = ROOT / filename
        if check:
            current = path.read_text(encoding="utf-8") if path.exists() else ""
            if current != text:
                stale.append(filename)
            continue
        path.write_text(text, encoding="utf-8")
    if stale:
        print("Stale documentation HTML: " + ", ".join(stale), file=sys.stderr)
        print("Run python3 site/render.py", file=sys.stderr)
        return 1
    if not check:
        print(f"Wrote {len(rendered)} pages to {ROOT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
