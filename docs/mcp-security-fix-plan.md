# MCP Security Fix Plan

Derived from the MCP security audit of 2026-12-29 (Aegis `d3b7f6c`, Sourceful `bb3da25`,
OpenRoleKB `bbc59b0`). Static observations, not proven exploits. Total ~10-12h over two
weeks, inside the 20h/week prep track (project slice). Order = risk reduction per hour.

## Week 1 — Aegis trust semantics + prompt boundaries (~5-6h)

### A1 HIGH Rug pull / tool poisoning — pin tool descriptors (~2-3h)
- [ ] Hash each MCP tool descriptor (name + description + input schema + annotations)
      at discovery/attach time; store the pin with the server connection.
- [ ] On re-list, diff against the pin. Changed descriptor => block the tool and
      require explicit re-approval showing the diff; never silently overwrite cache.
- [ ] Keep annotations (readOnlyHint/destructiveHint) instead of dropping them;
      surface them in the tool picker.
- [ ] Regression test: mutate a stub server's description between runs, assert block.

### A2 HIGH Excessive agency — approval by default (~1h)
- [ ] Default human approval ON for MCP tools that are not annotated read-only
      (unknown annotation = treat as write).
- [ ] Publish-time warning when a workflow exposes owner-credential MCP tools to
      external callers; document confused-deputy boundary in SECURITY_MODEL.md.

### A3 MEDIUM Tool-result injection — untrusted framing (~1h)
- [ ] Wrap MCP tool results with provenance + "untrusted data, not instructions"
      framing before returning to the model; keep size bounds + secret redaction.
- [ ] Add 2 injection eval cases (tool result instructing exfiltration / tool misuse).

### Prompt boundaries in Sourceful / OpenRoleKB (~2.5h, separate repos)
- [ ] F3 Sourceful: untrusted-excerpt delimiters/framing in build_rag_prompt + 3 evals.
- [ ] F4 OpenRoleKB: data-not-instructions line + delimiters in rerank/judge prompts;
      validate judge output schema; 1 adversarial eval case.
- [ ] F7/A6: Gemini key to header (Sourceful); https-only MCP endpoints in Aegis
      (loopback/allowlist excepted). (~30 min)

## Week 2 — Credential, fetch & server hardening (~5h)

- [ ] F1 Sourceful: write MCP server security requirements into roadmap B2 before
      building (OAuth audience validation, no token passthrough, scope from token
      not tool args, descriptor versioning). (~45 min)
- [ ] A5 Aegis /mcp: body-size cap before auth, Origin validation
      (security_settings), invoke-key expiry/rotation design; stdio bridge
      refuses http:// for non-loopback. (~90 min)
- [ ] F6 Sourceful: streaming body cap in URL ingest; document DNS-rebinding
      residual risk. (~90 min)
- [ ] F5 Sourceful: exact .atlassian.net suffix + https-only for Confluence base URL.
- [ ] F2 Sourceful: credential encryption design note + failing test before any
      write path to credentials_encrypted. (~60 min)
- [ ] A7/F8/F9: scrub tool args/results in run trace; stable error codes;
      CORS startup validation. (~45 min)
- [ ] A4 Aegis: document stdio enablement blast radius in .env.example/UI;
      command allowlist if time. (~30 min)

## Done criteria
- A1-A3 merged with tests; descriptor mutation demonstrably blocked.
- No MCP tool executes write actions without approval by default.
- Sourceful MCP requirements written before any MCP server code.
- Audit doc updated with fix status per finding.
