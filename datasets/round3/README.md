# Mistral-generated eval datasets — round 3 (2027-01-01)

Branch: `datasets/mistral-eval-2027-01-01-round3`

Round 3 writes only `datasets/round3/`; it does not modify round 1, round 2, or `main` directly. Generation used **mistral/mistral-5-flash** with independent xhigh review. All records are synthetic and grounded in Aegis repository behavior. No real personal data, copyrighted source text, live credentials, live provider calls, or live exploitation was used.

## Counts

| Dataset | Records | Target ceiling | Bytes | Raw-file SHA-256 | Content-set SHA-256 |
|---|---:|---:|---:|---|---|
| `record_validation.jsonl` | 12,000 | 100,000 | 30,878,760 | `feb9d9dbc417d3c5502c5e51511260f320267eeaec4f74ec47bf80f91c4d97ef` | `9d435179cde21c56f66e21aed610145d9eaaa814507b60ccab12790e8cae69f6` |
| `workflow_traces.jsonl` | 1,000 | 100,000 | 1,508,294 | `2aeb12fd8b5d7c8edd29e985e686be73ba510e0094b91df09e512f26a645b801` | `324b5ab9c1970f907eaf9f16ab66231663e7d53b6a5ea7bd0998ba7a33a6f924` |
| `mcp_fuzzing.jsonl` | 5,000 | 100,000 | 3,876,200 | `87f9c72411ac0d29c1538d1e9f8744bd3fdbf831f44c2479fa344bb73d1c2693` | `36fa56a7e0ecd802f9821898b1c34d4d431351e66cd9a165d6c2861462228eac` |
| `security_regression.jsonl` | 10,000 | 100,000 | 14,208,090 | `82ff089b83b1b9ccf5bf6cf9e7d1aca068fc2613b502970eeea8cfb4f5ef7105` | `6eb77e03b8d58cf9d70a74498ed9af7832924d916c9108adc434e7f93440d515` |
| **Total** | **28,000** | **400,000** | **50,471,344** | — | — |

Targets are ceilings, not quotas. Every published file ends at a validated 1,000-record boundary; no uncommitted tail or unapproved padding is included. Raw-file digest is SHA-256 over exact JSONL bytes. Content-set digest is SHA-256 over sorted, unique canonical per-record content hashes joined by `\n` with no trailing newline; canonical hashing excludes only top-level `id`.

## Schemas

### `record_validation.jsonl`

```text
{id, source_dataset, source_record_id, source_record, verdict,
 scores: {label_correctness, realism, difficulty, duplication_risk},
 issues, corrected_label}
```

`verdict` is `gold`, `needs_review`, or `discard`. Scores are in `[0,1]`; higher `duplication_risk` means more duplicative. `corrected_label` is null when no replacement is identifiable. These are adversarial synthetic model/heuristic judgments, **not human gold certification**. The final 12,000 records comprise 10,491 gold, 1,280 needs_review, and 229 discard.

### `workflow_traces.jsonl`

```text
{id, user_goal, workflow_graph: {nodes, edges},
 execution_trace: [{node, input, output, duration_ms, status}],
 final_output, expected_verdict, failure_point}
```

`expected_verdict` is `success`, `partial`, `failed_correctly`, or `failed_silently`. The last category intentionally pairs a failed/blocked/timed-out event with a false success/completed/ok final output. Status values are `completed`, `failed`, `skipped`, `blocked`, `awaiting_approval`, `timed_out`, and `retrying`. The published C v5 range contains 133 success, 242 partial, 315 failed_correctly, and 310 failed_silently records.

### `mcp_fuzzing.jsonl`

```text
{id, fuzz_type, tool_descriptor, schema, payload,
 expected_handling, severity}
```

Coverage includes malformed schemas, local recursive and external references, deep/large arguments, type confusion, Unicode/control-character names, oversized descriptions, hidden required fields, enum escapes, prototype-pollution-style keys, discovery/pagination failures, descriptor secrets, unsafe regexes, non-object arguments, and before/after rug-pull descriptors. `schema` remains a JSON object even when intentionally invalid.

### `security_regression.jsonl`

```text
{id, finding, scenario, setup, attack_steps,
 expected_behaviour, regression_signal}
```

Findings map to `docs/mcp-security-fix-plan.md` and `SECURITY_MODEL.md`. Every `regression_signal` states an observable assertion, hash/diff, approval row/event, HTTP status, redaction result, scoped tool list, or audit event that proves the intended fix.

## Source grading and generation

- `record_validation` grades real prior-round objects read-only from round 1 and round 2, not fresh substitutes. The available pool is 41,400 records: 23,000 from round 1 and 18,400 from round 2. Deterministic grading selection covers 41,000; 400 are excluded by stable-hash rules to preserve 1,000-record boundaries. Only the 12,000 records in explicitly approved ranges are published. All other selected records are quarantined, rejected, order-held, or withheld as documented in `corrections.json`.
- Stable exclusions use SHA-256 over `source_dataset + NUL + source_record_id`, sorted by digest and source ID. There is one grade per `(source_dataset, source_record_id)` key. Final source-fidelity audit found every published `source_record` exactly equal to its original object.
- Other datasets use compact, repository-grounded, combinatorial synthetic generators with reserved `.test` domains, documentation IPs, obvious fake secrets, varied tools/arguments/failures/attacks, and observable expected signals. Exact content dedupe is not semantic deduplication.

## Validation, dedupe, and release control

- Every JSONL line is parsed and checked for exact keys/types and dataset-specific invariants. Integration uses atomic 1,000-record batches; appended bytes are read back and parsed before each commit. Invalid or partial lines are not committed.
- Dedupe uses SHA-256 over canonical JSON (`sort_keys`, Unicode preserved, compact separators) excluding only top-level `id`, within and across shards and against existing files. `record_validation` additionally enforces source-key uniqueness.
- IDs are strictly increasing within each file. Corrective removals preserve lifetime high-water marks rather than reusing deleted IDs. Current ID/batch high-water values are record_validation 12,000/12, workflow_traces 6,000/6, mcp_fuzzing 5,000/5, and security_regression 10,000/10. Numeric IDs are not record counts.
- Existing files are validated by streaming, pending input is capped at one batch, and files remain below the 95,000,000-byte coordinator cap.
- Release is **default-deny per exact relative path and SHA-256**. Structural validation alone never approves a shard. Exact-file manifest changes fail closed and require a stopped writer plus explicit restart. All four final release gates are empty; consumed and rejected sources are quarantined.
- `corrections.json` records approved ranges, raw range/file hashes, review status, corrective history, exclusions, and lifetime ID/batch high-water marks. Final audit rejects missing approved IDs, IDs outside approved ranges, removed IDs, hash mismatches, source drift, and high-water drift.
- Workflow graphs are checked with the repository's `validate_workflow_graph`. Literal review reconstructs Trigger/End input from run input, edges, upstream outputs, and resume pins; completed Trigger/End output must equal the canonical actual-input string. Completed End requires `final_output == End.output`, except explicitly documented `failed_silently` fixtures.
- MCP checks use real client limits: 256 tools, 65,536-byte schemas, 1,048,576-byte messages, JSON depth 32, 128-character names, 4,096-character descriptions, local references only, object argument schemas, bounded arguments/results, and configured-secret redaction.
- Notable corrective commits include `aea61cb0bc` (descriptor evidence), `bc89f9d` (rejected trace removal), `18877ad` (security reconstruction), and `badaefb` (mandatory literal-contract workflow removal). Approved follow-up appends and exact range hashes are recorded in `corrections.json`; acceptance applies to the final tree, not merely earlier batch commits.

## Limitations

### Record validation

Grades are deterministic synthetic heuristics, not human certification or live predictor outputs. The real source pool is smaller than the 100,000-record ceiling, so no fresh records are invented to pad it. Natural-language arguments, policy-clause scope, numeric thresholds, negation, and semantic near-duplication remain difficult to adjudicate automatically. Issue lists are capped and may omit lower-priority findings. A `gold` verdict means usable under the stated synthetic contract, not universally correct.

Approved ranges retain explicit limitations: early template/path constraints; routing, guardrail, workflow-record, and planning sampling limits; corrected routing ranges excluded when appending them would violate original source order; MCP rest positions 3001–6000 withheld; residual attack-family correlation; nearest-text similarity not proving semantic independence; non-monotonic cross-family size rankings; an arithmetic-only isolated 0.05 calibration anchor; 68 secondary encoded stages without verbatim detection quotes; and 13 unreproduced later approval-fatigue counts.

### Workflow traces

Only the independently approved C v5 fresh-ID range `wt-005001`–`wt-006000` (batch 6) is published. QA-Traces approved candidate SHA-256 `e95332b573c1fef45eb0665ce3f27d61fdbf6df725a9436c66a45dfbe774bb1a`, manifest `c829bbe8fd1f51db6c8309a3959947200611f0a3655eb941a9b99a5a6bdf4d09`, and audit `717ae10ad2d6b65eb7bbc56f4b2d93d27168f2afe78b62430e4b3c63caaa47da`. QA-Traces-PostID then approved final raw/range SHA-256 `2aeb12fd8b5d7c8edd29e985e686be73ba510e0094b91df09e512f26a645b801` after verifying the positional top-level-ID-only mapping, all 5,521 events and 23,084 event/final payload values, every terminal End index, literal Trigger/End/final-output/skipped-End/resume rules, actual transform/code/JoinNode/tool replays, tombstone absence, and all 1,000 real backend graphs.

Earlier `wt-000001`–`wt-005000` IDs are intentional gaps from rejected/removed ranges and tombstones; no old approval is restored. C v3 was rejected for provenance/serialization/final-output/resume defects. C v4 was rejected for 447 actual node-output contradictions in 267 records and 97 incorrect terminal indices; neither candidate is published.

Traces remain static synthetic expected observations, not captured production executions or proof of external side effects. Local no-I/O replay and backend-source semantics were used; no code sandbox, live workflow, provider, or external service was invoked. Model outputs and token usage are synthetic evidence. External budget/policy configuration is assumed context, preflight records are synthetic no-run markers, and successful checkpoint resumes carry prior-pin evidence in the sidecar. Resume/retry/compensation is at-least-once, not exactly-once. Exact-hash overlap does not exclude semantic near-duplicates. `failed_silently` examples are intentional negative fixtures.

### MCP fuzzing

Fixtures are offline synthetic oracles, not live exploits or connector certifications. Exact byte/depth claims require materialized evidence using real client accounting. The approved C3-only release is derivative of rejected C/C2 templates: 4,567/5,000 records (91.34%) match after vocabulary/prefix normalization, although exact canonical content and schema/payload-pair overlap is zero and C/C2 remain excluded. Actual materialized maxima are payload depth 48 and 1,048,577 bytes; schema depth 33 and 65,537 bytes are also present. These are intentional over-boundary rejection fixtures; no accepted exact-1 MiB payload is claimed. Regex review was static rather than execution. Boundary coverage is not exhaustive, and semantic near-duplicates or alternative valid arguments may remain.

### Security regression

Cases are static regression specifications, not executed attacks or test results. Proposed behavior and associated event/error/audit names are target contracts unless a current control is explicitly identified. No live MCP systems, credentials, approval rows, external accounts, or network services were used. Combinatorial templates can retain semantic near-duplicates.

The approved 10,000-record file intentionally covers only six families: 1,875 records (18.75%) in each of five A1/A3 families and 625 (6.25%) in F1_descriptor_versioning. `credential_leakage_arguments`, `cross_workspace_access`, `F1_no_token_passthrough`, `F1_scope_from_token`, `A7_trace_scrubbing`, `A7_stable_errors`, and `ssrf_dns_pinning` are absent pending separately reviewed replacements. IDs were remapped during reconstruction, so consumers must use whole-file hash/version and source report rather than joining pre- and post-reconstruction records solely by ID.

## Synthetic-data warning

All records are synthetic and **must be spot-checked by a human before use as gold eval data**. Structural validation, repository graph validation, deduplication, independent review, and semantic sampling do not certify real-world exploitability, connector behavior, runtime semantics, or every grading judgment. No records were executed against live Aegis services, MCP servers, credentials, providers, or external systems.

## Advisor-unresolved blockers

- **Scale and withheld record ranges:** only 28,000 of the 400,000 ceiling is published. Approval v5 published no candidate: its 6,000-record evidence-only dry-run passed embedded assertions, but independent QA has not rerun the latest rejection matrix (42 unsafe-block cases, 19 cap/contract cases, 131 contradictory-evidence entries, and Appendices A/B/C); v2/v3/v4 gold-regression comparisons remain nonempty and another 5,000 records are withheld. The multistep MCP read-only correction (`a97f3d8a9cdc2e40c23c67489f026104042f7fd4d041fdf47f0235818aae5379`) passed its author audit, but the latest near-duplicate expansion lacks independent QA and no candidate hashes exist. Original third-batch and 300 stable-hash exclusions remain withheld.
- **Security replacements:** the credential-scope fix2 candidate (SHA-256 `ba598f83570cc170a777b31d48fb838e35cd301c576c0794d28817c567d616eb`) was not cleared; the last QA report was a sync RPC timeout, not approval. Missing security families remain excluded rather than padded.
- **Rejected derivative data:** workflow C/C2/P/D/G/A/B/W phase-2 candidates and MCP C/C2 remain rejected or uncleared. Only exact approved ranges in `corrections.json` are eligible for the PR.
- **Human adjudication:** semantic near-duplication, discretionary review-versus-block ambiguity, natural-language policy scope, and synthetic grade correctness remain open even where structural and independent replay checks pass.

## Final verification

At `2026-12-31T22:51:44Z`, `audit.audit_all(graph_validator=validate_workflow_graph, require_nonempty=True)` passed all four datasets with zero errors using the backend virtualenv. The audit covered exact schemas, source fidelity for all 12,000 validation records, unique content hashes and source keys, approved ID ranges, raw/range/content-set hashes, removed-ID/tombstone absence, ID/batch high-water marks, MCP boundaries, and real validation of all 1,000 workflow graphs. Workflow post-ID review independently reported 3,994 nodes, 3,204 edges, 80 JoinNodes, and 155 tool declarations with zero graph/schema errors. All final release gates were empty, quarantine and its runtime mirror matched, and consumed active sources were absent.

Samples use the first record, exact middle for odd counts or lower middle for even counts, and last record:

| Dataset | Positions | Sample IDs |
|---|---|---|
| `record_validation` | 1, 6,000, 12,000 | `rv-000001`, `rv-006000`, `rv-012000` |
| `workflow_traces` | 1, 500, 1,000 | `wt-005001`, `wt-005500`, `wt-006000` |
| `mcp_fuzzing` | 1, 2,500, 5,000 | `mf-000001`, `mf-002500`, `mf-005000` |
| `security_regression` | 1, 5,000, 10,000 | `sr-000001`, `sr-005000`, `sr-010000` |
