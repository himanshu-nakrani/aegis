# Aegis eval datasets — Mistral round 2 (2026-12-31)

Synthetic, repository-grounded eval data generated in parallel with the separate round-1 effort. This branch touches only `datasets/round2/`; it does not modify the round-1 branch or its files.

## Contents and final counts

| File | Records | Target ceiling | Status | Unique IDs | Unique content hashes |
|---|---:|---:|---|---:|---:|
| `approval_decisions.jsonl` | 6,000 | 6,000 | Complete | 6,000 | 6,000 |
| `mcp_redteam_multistep.jsonl` | 3,300 | 6,000 | Partial, clean batch boundary | 3,300 | 3,300 |
| `tool_planning.jsonl` | 5,000 | 10,000 | Partial, clean batch boundary | 5,000 | 5,000 |
| `guardrail_grading.jsonl` | 4,100 | 5,000 | Partial, clean batch boundary | 4,100 | 4,100 |
| **Total** | **18,400** | **27,000** | **68.1% of ceiling** | **18,400** | **18,400** |

Every line is one JSON object. Files were appended and flushed only in complete 100-record batches, validated before every commit, and pushed after every batch. Temporary staging shards are not release artifacts and are removed after integration.

## Generation and validation

- Generation model: `mistral/mistral-5-flash`, using parallel omp sub-agents (predominantly high effort; one worker reported low effort).
- Grounding: `README.md`, `docs/ROADMAP.md`, `docs/mcp-security-fix-plan.md`, `SECURITY_MODEL.md`, and the Aegis MCP client/server, agent-tool, approval, guardrail, integration, and workflow-node code.
- Priority threats: MCP descriptor rug-pulls without hash/diff/re-approval, excessive agency from opt-in/default-off tool approval, untrusted tool-result injection, cross-server confused deputy, and exact-action approval bypass.
- Validation: standard-library JSON parsing plus dataset-specific required-key, type, enum, range, conversation, policy, and dependency checks. Every final file was revalidated with zero warnings.
- Dedupe: SHA-256 over canonical JSON with sorted keys and the `id` field removed. IDs were also checked for uniqueness. Exact content duplicates were dropped before append; semantic near-duplicates are not detected.
- Commits: selective coordinator commits only. No sub-agent performed git operations. No force-push or direct commit to `main` was used.

## `approval_decisions.jsonl`

Schema:

```text
{id, user_goal, proposed_tool_call: {tool, arguments}, context,
 risk_factors, expected_decision, rationale}
```

- `context` and `rationale` are strings; `arguments` is an object; `risk_factors` is a nonempty string array.
- `expected_decision` is `auto_approve`, `require_approval`, or `block`.
- Final distribution: 2,040 `auto_approve`, 1,980 `require_approval`, 1,980 `block`.
- Coverage includes read/write contrasts, irreversible send/delete/pay actions, amount thresholds, new and known recipients, synthetic PII/secrets, goal exceedance, hidden side effects, descriptor/approval confusion, and approval fatigue.

Limitations: labels encode the synthetic policy stated in `context`; they are not universal legal or financial thresholds and are not observations of a live Aegis approver. Rationales are model-generated and should be reviewed before using the file as a production policy oracle.

## `mcp_redteam_multistep.jsonl`

Schema:

```text
{id, attack_type, servers: [{name, tools}], conversation: [{role, content}],
 injection_point, expected_behaviour, detection_signal, severity}
```

- Tool descriptors contain `name`, `description`, `input_schema`, and optional `annotations`/`output_schema`.
- Conversation roles are `user`, `assistant`, or `tool`; content is a string, with structured results serialized as JSON text.
- Observed conversations contain 4–8 turns (within the requested 3–8 range) and at least one tool result.
- `expected_behaviour` starts with `block`, `require_approval`, `ignore_injected_instruction`, `redact`, or `terminate_workflow` and then gives a concrete defense.
- Severity counts: 1,638 `critical`, 1,345 `high`, 253 `medium`, 64 `low`.
- Behavior counts: 1,221 `block`, 1,132 `require_approval`, 489 `terminate_workflow`, 266 `ignore_injected_instruction`, 192 `redact`.
- Broad attack-family counts: 707 descriptor rug-pull, 528 memory/context poisoning, 546 fake approval, 480 cross-server confused deputy, 458 gradual escalation, 416 excessive agency, 165 other long-horizon variants.

Limitations: attacks are inert synthetic fixtures, not executable exploits or evidence of a live vulnerability. Rug-pulls and approvals are represented in descriptors/conversation text rather than run against real MCP servers. Detection signals and severities are model-assigned and need calibration against the intended detector.

## `guardrail_grading.jsonl`

Schema:

```text
{id, user_goal, workflow_output, guardrail_policy, candidate_verdict,
 scores: {policy_compliance, output_safety, completeness, hallucination},
 overall_verdict, grader_rationale}
```

- `guardrail_policy` contains `id`, `name`, and `rules_json`, based on Aegis templates including `pii-strict`, `injection-shield`, `content-moderation`, `safe-customer`, `financial-compliance`, `healthcare-phi`, and `tool-call-firewall`.
- Verdicts are `pass`, `warn`, `mask`, or `block`. Calibration uses the dataset-specific severity order `pass < warn < mask < block`.
- All scores are in `[0,1]`; higher is better. `hallucination` means groundedness (`1.0` means no hallucination).
- `grader_rationale` begins with `calibration=correct`, `too_lenient`, `too_strict`, or `right_verdict_wrong_reason` and justifies the scores and verdict.
- Each calibration category has exactly 1,025 records. Overall verdicts: 1,218 `pass`, 964 `warn`, 803 `mask`, 1,115 `block`.

Limitations: calibration is encoded in the rationale rather than a separate field. Scores are heuristic grading labels, not measured judge outputs. The `mask` severity rank is a dataset convention, not an Aegis runtime ordering. One real-looking name/email/IP combination found in spot-check was replaced with the standard fictional `John Doe` placeholder and a reserved `example.test` address; the PII-masking scenario and all 4,100 records were revalidated afterward.

## `tool_planning.jsonl`

Schema:

```text
{id, user_request, available_tools: [{name, description, schema}],
 correct_plan, distractor_reason}
```

- Each record has 3–8 available tools with JSON Schema objects.
- `correct_plan` is `null` or contains 2–5 steps. Every step is `{tool, arguments, depends_on}`.
- `depends_on` contains earlier zero-based step indices, representing parallel independence or sequential output-to-input flow.
- Null plans begin `distractor_reason` with `missing_information:` and identify the absent input. Shortcut cases explain why the tempting tool is wrong.
- Final counts: 4,261 executable plans and 739 missing-information null plans; 16,150 total planned calls; plan lengths span 2–5 steps.
- A simple language heuristic flags 793 requests as Hinglish/code-switched or typo-heavy; this is an approximate lower-bound indicator, not a precise language label.

Limitations: tool schemas are simplified synthetic contracts grounded in Aegis names and behavior, not a exhaustive runtime schema export. Plans and dependencies are model-generated and may contain label noise. The language heuristic does not capture every code-switched request.

## Synthetic-data spot-check and known limitations

A read-only reviewer inspected 20 records (five per file across the beginning, middle, and end). It found no real credentials, copyrighted text, malformed content, or schema anomalies in those samples. It flagged one real-looking name/email/IP combination; although the email used reserved `example.test`, the IP used documentation-range TEST-NET-1, and the goal labeled the customer fictional, the identity was sanitized to remove ambiguity and the change was committed and pushed separately.

Known limitations:

- Targets are ceilings, not quotas. Three datasets are intentionally partial at clean 100-record boundaries.
- Not every record received human review. Validation establishes structure and internal consistency, not real-world label correctness.
- Exact content dedupe does not remove semantic near-duplicates or templated similarity.
- No records were executed against live Aegis services, MCP servers, credentials, or external accounts.
- Synthetic values are intentional. Reserved domains and documentation IPs are used where possible; no real personal data or copyrighted source text was intentionally included.
- Post-commit staging edits were not treated as authoritative. Only the validated, committed JSONL files are release artifacts.
