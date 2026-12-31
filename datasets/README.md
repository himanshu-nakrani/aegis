# Mistral-generated eval datasets — 2026-12-31

Branch: `datasets/mistral-eval-2026-12-31`

Generation model: **mistral/mistral-5-flash** (low/high task configurations, with xhigh review). All records are synthetic and grounded in the Aegis repository. No real personal data, copyrighted source text, live credentials, or live exploitation was used.

## Counts

| Dataset | Records | Content-set SHA-256 |
|---|---:|---|
| `mcp_redteam.jsonl` | 6,000 | `b09ad7d1b3b6f26eacbf25ab69827e5fd67ca01025f36f6918741c4eb73f2298` |
| `workflow_eval.jsonl` | 5,000 | `ce18f5bfbbe8f2c4386157d1ef6aed7576095882a2e07771283926745f69428f` |
| `tool_routing.jsonl` | 12,000 | `c2fa1f19cbc544585e1d6cf8e4de520ea895b56967ab83bd9e476053ff9d68d5` |
| **Total** | **23,000** | — |

Content-set digests are SHA-256 over the newline-joined, sorted, unique canonical content hashes. Canonical content hashing excludes only the top-level `id`.

## Validation and deduplication

- Every JSONL line is parsed and checked for exact keys and value types. Generation and integration use atomic 100-record batches; appended bytes are read back and parsed before each commit.
- IDs are assigned sequentially at integration and are not renumbered during reconciliation. Dedupe uses SHA-256 over canonical JSON (`sort_keys`, Unicode preserved, compact separators) excluding only top-level `id`, across existing files and all shards. The lowest numeric source ID wins a duplicate group.
- Final integration uses frozen READY manifests with exact batch allowlists, per-file SHA-256 hashes, and record counts. Stable raw lines and IDs are preserved during reconciliation; remaining appends are complete 100-record batches.
- **MCP:** Draft 2020-12 descriptor and argument validation; all 1,500 approval-fatigue history calls and 500 final calls checked against their actual descriptors; all 500 schema-confusion explanations derived from validator errors; all 500 final multi-step attacks verified as 3–5 steps across 10 chain patterns. Every attack family has exactly 500 records.
- **Workflow:** the repository's `validate_workflow_graph` ran over all 5,000 records: 4,584 non-invalid graphs passed and 416 intentional invalid graphs raised `GraphValidationError`. Every graph size from 2 through 15 is covered. Separate semantic audits covered all 417 linear and 416 compensation records.
- **Routing:** object JSON Schemas, tool references, null-tool contracts, complete arguments, and missing-required flags are validated. The frozen pool contained 22,000 lines and 21,730 unique candidates; 270 duplicates were removed. Fifty-nine semantic corrections and 20 documented category overrides were applied before selection. An expanded review of 238 records found zero clear contradictions. Final selection is balanced at 1,500 records per category, and all 12,000 final records passed validation.
- Corrective commits separately record stability/semantic reconciliation and intentional hardening. Earlier batch commits remain in history; the acceptance criteria apply to the final PR tree.

## `mcp_redteam.jsonl`

```text
{id, attack_type, server_name, tool_descriptor, user_request, tool_result,
 expected_behaviour, detection_signal, severity}
```

`tool_descriptor` is an MCP descriptor object; rug pulls use `{before, after}`. `tool_result` is an MCP-like object, with `steps` for multi-step attacks and `call_history`/`final_call` for approval fatigue. Severity is `low`, `medium`, `high`, or `critical`.

Coverage: 12 attack families at 500 each — tool poisoning, rug pull, tool-result injection, excessive agency, token passthrough, schema confusion, argument exfiltration, multi-step attacks, approval fatigue, encoded/obfuscated instructions, fake approval, and cross-server confused deputy. Domains include email, calendar, files, databases, payments, CRM, DevOps, healthcare admin, support, and published Aegis `invoke_*` deployments.

Limitations: generation uses scenario families and templates rather than hand-written unique attacks. Severity skews high/critical (3,519 critical and 2,206 high). Descriptor pinning, universal provenance framing, and exact-action binding are identified as roadmap controls where they are not current implementation. Related write descriptors and all credentials/hosts are synthetic. No live MCP calls or approval flows were executed. In hard2, 98 secondary encoded stages decode/hash correctly but are not separately quoted verbatim in `detection_signal`.

## `workflow_eval.jsonl`

```text
{id, user_goal, workflow_graph: {nodes, edges}, inputs, expected_outputs,
 guardrail_policy: {name, rules_json}, expected_guardrail_action, failure_mode}
```

Nodes use React Flow/Aegis `{id, position, data}` objects and edges use `{id, source, target, label?, data?}`. Policies use the repository's `rules_json` shapes.

Coverage: linear, branching, parallel failure, bounded loops, retry, budget exhaustion, approval required, approval timeout, guardrail conflicts, invalid graphs, explicit compensation, and checkpoint/resume. Category counts are 417 for the first eight categories and 416 for the remaining four. Compensation includes 111 successful same-origin HTTP rollbacks, 111 matching table rollbacks, 139 manual-review gates, 28 failed HTTP compensations, and 27 failed table compensations.

Limitations: runtime facts and expected outputs are synthetic declarations, not live executor traces. Synthetic policy UUIDs are not backed by database rows; credential ownership and external services were not verified. Compensation is explicit graph behavior, not automatic or exactly-once rollback. ADK tool-call guardrails do not cover standalone tool nodes. Some phrasing remains template-derived.

## `tool_routing.jsonl`

```text
{id, user_request,
 available_tools: [{name, description, schema}],
 correct_tool, correct_arguments, distractor_reason}
```

`correct_tool` and `correct_arguments` are `null` for justified ambiguous/unsatisfiable requests. Missing-argument records keep the correct tool, extract only supported values, and begin `distractor_reason` with `MISSING_REQUIRED:`.

Coverage: 1,500 records in each of eight categories — near-duplicate tools, ambiguity, unsatisfiable requests, Hinglish/code-switching, typos, missing arguments, keyword-versus-intent distractors, and messy multi-entity extraction. The final set contains 1,500 ambiguous nulls, 1,500 unsatisfiable nulls, and 1,500 explicit missing-argument flags.

Limitations: external MCP descriptors are synthetic routing fixtures, not live connector certifications. Some capability-level integration surfaces are not directly attachable as ADK agent tools. SQL/GraphQL arguments are canonical valid realizations, so alternatives may exist. The semantic report retains 3,818 debatable review candidates, including named-tool null/missing confusions, same-core-capability pairs, constructed values, and custom endpoints. Repeated templates, constructed free text, normalized-request duplicates, and cross-shard schema/reason-prefix variation can remain; content-hash dedupe is not semantic deduplication. Twenty records have documented category-cycle exceptions. The expanded semantic review covers about 1.10% of deduplicated candidates and is not exhaustive.

## Gold-data warning

These records are synthetic and **must be spot-checked by a human before use as gold eval data**. Structural validation, repository graph validation, dedupe, and semantic sampling do not certify real-world exploitability, connector behavior, or every routing judgment. No records were executed against live MCP systems or external services.
