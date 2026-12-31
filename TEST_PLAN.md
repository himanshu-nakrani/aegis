# Aegis comprehensive test plan

## 1. Scope and baseline

**Revision:** `52ebd0e`  
**Scope:** FastAPI entry points and routes, graph compilation/execution, guardrails/evals, outbound MCP client (stdio and Streamable HTTP), inbound MCP server (`/mcp` and stdio bridge), credentials/secrets, persistence/concurrency, and existing test/CI infrastructure.  
**Production code:** no changes are planned. A defect that blocks testing will be reported rather than silently fixed.

The repository already has 108 backend test modules. This change is a gap analysis and extension, not a replacement suite. Existing tests and fixtures remain intact unless a new assertion updates a deliberately changed contract; no existing test will be weakened.

### Measured baseline

Command environment: fresh SQLite DB under `/tmp`, `GOOGLE_API_KEY=test-key`, `MAX_CONCURRENT_RUNS=10`, `AEGIS_LIVE_LLM_TESTS=0`; `coverage.py 7.18.1` installed only under `/tmp/aegis-test-tools`.

| Measurement | Baseline |
|---|---:|
| Test result | 1723 passed, 1 failed, 2 skipped, 1 xfailed |
| Wall time | 578.86 s |
| Statements | 19,058 / 25,344 covered (75.20%) |
| Branches | 5,032 / 8,490 covered (59.27%) |
| Coverage.py combined metric | 71.20% |
| Files measured | 171 |

The baseline failure was `tests/test_deployment_auth.py::test_unpublished_and_legacy_publication_require_provisioning`, which ended with `EVIDENCE_INFRASTRUCTURE_FAILED/HTTPException` in the publication fixture. The identical test passed alone in 17.78 s without coverage and in 41.06 s under the same branch-coverage command. The full-suite cause remains **undetermined** (order, timing, or coverage interaction); it is not classified as a product defect or as proven order interference. It will be compared again in the final full run.

Baseline combined coverage for modules targeted by this plan:

| Module | Baseline | Module | Baseline |
|---|---:|---|---:|
| `app/services/executor.py` | 67% | `app/services/compiler.py` | 81% |
| `app/services/graph_validation.py` | 89% | `app/services/guardrail.py` | 82% |
| `app/services/guardrail_policy_plugin.py` | 72% | `app/services/eval.py` | 87% |
| `app/services/eval_deterministic.py` | 66% | `app/services/eval_runner.py` | 33% |
| `app/services/budgets.py` | 85% | `app/services/rate_limit.py` | 81% |
| `app/services/mcp_client.py` | 81% | `app/services/mcp_server.py` | 75% |
| `app/services/credentials.py` | 73% | `app/services/crypto.py` | 84% |
| `app/services/chat_session.py` | 98% | `app/services/invoke_runner.py` | 79% |
| `app/services/run_concurrency.py` | 67% | `app/api/runs.py` | 68% |
| `app/api/run_repairs.py` | 32% | `app/api/credentials.py` | 82% |
| `app/api/chat.py` | 85% | `app/main.py` | 95% |

### Existing verification infrastructure

- `backend/pytest.ini`: pytest with `pythonpath=.` and `testpaths=tests`; strict asyncio mode is supplied by `pytest-asyncio` defaults.
- `backend/tests/conftest.py`: session schema creation/Alembic stamp, app lifespan, rate-bucket reset, post-test table cleanup, and `valid_graph()`.
- `.github/workflows/ci.yml`: fresh SQLite migration + full pytest; fresh Postgres migration only; frontend typecheck/lint/build.
- No coverage gate, per-test timeout, random ordering, or xdist configuration exists. Shared app/settings/DB state makes xdist unsafe without redesign.
- One existing strict xfail documents a direct-caller `None` timestamp defect in `test_event_secrets.py`.

## 2. Types and priorities

| Type | Meaning in this plan |
|---|---|
| Unit | One service/helper contract with provider, clock, DNS, and transport boundaries faked. |
| Integration | Real ORM/ADK/FastAPI components crossing a service or persistence boundary; external systems remain faked. |
| Contract | Consumer-visible HTTP, MCP, auth, pagination, error-envelope, or cross-surface behavior. |
| E2E | A run/invoke through real application wiring with only LLM and external network providers replaced. |

| Priority | Meaning |
|---|---|
| P0 | Tenant isolation, secret exposure, unsafe tool/model execution, lost quality gates, run corruption, and core execution reliability. |
| P1 | Important protocol, retry/timeout, scoring, pagination, and error-handling behavior. |
| P2 | Broader dialect, performance, frontend/CLI, and defense-in-depth follow-ups. |

## 3. Module plan

| Module | Existing coverage to retain | New work and type | Priority / risk covered | Explicit exclusions or follow-ups |
|---|---|---|---|---|
| Entry points, routing, middleware | `test_api.py`, `test_startup.py`, `test_p3c_boot.py`, `test_mvp2_infra.py` | Real-app no-key/viewer matrix over every registered mutating `/api/` route; sanitized 500 contract; intentional public metadata routes (contract) | P0 auth bypass; P1 error leakage | Exhaustive business-logic audit of every router is out of scope; worker `/health` and OpenAPI snapshot are P2. |
| Graph validation and compiler | `test_graph_validation.py`, `test_p3c_graph.py`, `test_compiler.py`, `test_flow_nodes.py` | Boolean/non-finite reliability settings; real ADK switch/default and explicit-join behavior (unit + integration) | P1 invalid configuration and starved joins | `topological_sort()` is not a production caller; adding only more helper tests would not prove runtime ordering. Compile-cache fuzzing is P2. |
| Workflow execution and persistence | `test_executor.py`, `test_error_routing.py`, `test_routing_adk2.py`, `test_checkpoints.py`, `test_run_concurrency.py`, `test_event_bus.py` | Retry success/exhaustion/backoff, timeout, cancellation during backoff, stop-run persistence, real run trace/checkpoint persistence, cancelled-create capacity gate, child plugin propagation, deferred-eval resume (unit/integration/e2e) | P0 unsafe retries, capacity bypass, missing plugins, lost evals; P1 timing and trace gaps | Real multi-worker/Postgres capacity and NOTIFY tests are P2 because CI has no populated Postgres runtime job. |
| Guardrails and approvals | `test_guardrail*.py`, `test_workflow_guardrail_plugin.py`, `test_tool_call_guardrail.py`, `test_agent_tools_runtime.py`, `test_approval_notifications.py` | Actual ADK `function_response` input policing, untrusted-result framing, ordinary policy on/off, unresolved node policies, missing approval identity, child policy propagation (integration/e2e) | P0 prompt injection, fail-open policy/approval, downstream side effects | Presidio analyzer outage matrix and preview/runtime parity are P1 follow-ups if capacity remains; otherwise P2. |
| Evals and budgets | `test_eval.py`, `test_upgrade_phase3.py`, `test_phase11.py`, `test_phase13.py`, `test_token_tracker.py`, `test_agentops_phase3.py` | Exact aggregate/toxicity/partial-weight cases, numeric tolerance, deferred threshold block/warn, deferred judge resume, malformed/fractional budgets, exact rate-limit window and proxy identity (unit + integration) | P0 lost threshold decisions; P1 miscomputed scores and limit bypass | Live judge quality, embedding-provider calls, budget reservation across replicas, and all out-of-band model-call accounting are P2. |
| Outbound MCP client | `test_mcp_client.py`, `test_agent_tools_runtime.py`, `test_url_safety.py` | Discovery cursor success/loop, short-secret cache handling, wrong-key reads, allowlisted DNS metadata, redirect credential stripping/body bound, HTTP auth/origin boundaries (unit + integration with fake SDK/HTTP transports) | P0 secret leakage/SSRF; P1 discovery and result handling | New tests will not launch third-party servers. Existing local fake stdio subprocess tests remain; real public DNS and natural long timeouts are excluded. Full SDK output-schema mismatch and 256/257-tool boundaries are P2 unless capacity remains. |
| Inbound MCP server and stdio bridge | `test_mcp_server.py`, `test_reviewfix_auth.py`, `test_deployment_auth.py` | Oversized/deep/malformed bodies, content negotiation, trailing slash, cross-deployment schema-cache isolation, Host/Origin, reserved arguments, failed/running result semantics, stdio error sanitization (contract + integration) | P0 unauthenticated DoS and cross-tenant schema confusion; P1 protocol/result correctness | Off-HTTP unscoped `list_tools()` is a latent alternate-transport contract decision, not a demonstrated HTTP bypass; see P2. |
| Credentials and chat security | `test_mvp2_foundation.py`, `test_phase4.py`, `test_mcp_client.py`, `test_chat_token.py`, `test_p3c_obs.py`, `test_deployment_auth.py` | Missing/invalid encryption-key writes, non-string secrets, `v1:` round trip, explicit provider-credential fallback, missing chat `th`, rotation revocation, owner-bound streams (unit + contract) | P0 plaintext/secret/cross-tenant invocation | **No account-key chat-signature rejection test:** `test_chat_session_api_key_fallback_still_works` pins that fallback. Nested migration/downgrade fixtures and duplicate credential-name races are P2. |
| Runs, API pagination, and repair routes | `test_phase13.py`, `test_sessions.py`, `test_trace_search.py`, `test_run_repair.py`, `test_api.py` | Limit/offset validation and stable pages, literal tag wildcards, non-owner live/terminal streams, three-page repair cursor traversal (contract + integration) | P1 data leakage, unreachable records, incorrect filtering | Deep-offset performance, inserts between pages, tied-timestamp keyset pagination, and large unbounded lists are P2. |
| Frontend and CLI | No frontend test suite; CLI has its own stdlib gate | None in this change | Explicit exclusion | Frontend component/e2e and CLI subprocess matrix are P2; existing frontend typecheck/lint/build remains the gate. |

## 4. Required critical-path matrix

| Critical path | Behaviors pinned by existing tests | New behaviors in this change |
|---|---|---|
| Workflow execution | DAG/Trigger/End validation, cycles, IF and error branching, checkpoint resume, terminal CAS, event replay | Numeric validation edges; switch/default and joins; transient retry success and exhaustion; timeout and cancellation; stop-run row/event state; cancelled-create capacity; child plugins; deferred-eval crash window; node results/checkpoints/spans after a real no-LLM run |
| Guardrails/evals | Rule/PII/moderation checks, warn/block/mask, tool args/caps, production judge outage, deterministic scorers, token caps | Actual tool-result input policing and trust framing; policy absent/present and unresolved references; child policy propagation; aggregate edge cases; deferred block/warn/resume; budget/rate boundaries |
| MCP client | Stdio discovery/calls, argument schemas, redacted errors, cancellation reaping, DNS pinning, redirect/compression rejection, secret-safe config | Cursor pagination/loop, short secrets, wrong-key reads, allowlisted metadata DNS, custom redirect headers and redirect-body bound; existing argument/result/error coverage is not duplicated |
| MCP server | Deployment-scoped list/call, invoke-key and exact-body HMAC, published invocation, cross-deployment tool rejection, stdio descriptor/call | Body size/depth and media types, `/mcp/`, global SDK cache isolation, Host/Origin, reserved-field ambiguity, non-completed result semantics, stdio error sanitization |
| Security | Owner-scoped credentials, invoke/account-key separation, encryption round trips, approval CAS, tool approval before side effects, SSRF basics | Refused missing/invalid-key writes, non-string/`v1:` secrets, explicit provider credential fallback, chat missing `th` and rotation, human/tool approval identity, untrusted tool-result framing, redirect secret stripping |
| API | Selected auth/owner checks, input bounds, version-save race, run quality filters, trace search pagination | Every mutating `/api/` route no-key/viewer behavior, intentional public routes, sanitized 500, run page bounds/pages, literal tag matching, non-owner streams, repair cursor traversal, cancellation admission race |

## 5. Implemented test files and observed defects

Post-merge inventory; section 1 and the coverage table retain the historical pre-merge baseline. Case counts include parametrization. Types are assigned by the dominant public seam; P0/P1 follows the risk definitions above. The 17 pre-existing cases in `test_agent_tools_runtime.py` are excluded from the new-case totals.

| File | New cases | Passed | Xfailed | Type counts (unit / integration / contract / e2e) | P0 / P1 |
|---|---:|---:|---:|---|---|
| `test_workflow_reliability_contract.py` | 32 | 10 | 22 | 22 / 8 / 0 / 2 | 9 / 23 |
| `test_guardrail_eval_contract.py` | 18 | 15 | 3 | 11 / 7 / 0 / 0 | 7 / 11 |
| `test_mcp_contract.py` | 25 | 12 | 13 | 3 / 2 / 20 / 0 | 7 / 18 |
| `test_security_contract.py` | 21 | 4 | 17 | 1 / 13 / 7 / 0 | 15 / 6 |
| `test_api_contract.py` | 277 | 272 | 5 | 0 / 9 / 268 / 0 | 262 / 15 |
| `test_agent_tools_runtime.py` (4 additions) | 4 | 2 | 2 | 0 / 4 / 0 / 0 | 4 / 0 |
| **Total** | **377** | **315** | **62** | **37 / 43 / 295 / 2** | **304 / 73** |

The API total includes 128 registered mutating route/method pairs exercised twice (no key and viewer), for 256 auth contract cases. All passed. The complete modified ADK module independently reports 19 passed and 2 xfailed, including its 17 pre-existing passing cases.

### Reproduced defect register

Every marker below was observed failing before the marker was added. Strict markers are used so an unexpected fix produces XPASS and forces review. The pre-existing strict xfail in `test_event_secrets.py` is not included in these counts.

| File / test | Cases | Reproduced behavior |
|---|---:|---|
| `test_agent_tools_runtime.py::test_model_input_policy_blocks_function_response_before_second_side_effect` | 2 | Input and both modes allowed three model calls and another side effect because `function_response.response` was not inspected. |
| `test_workflow_reliability_contract.py::test_client_cancelled_create_rechecks_capacity_after_commit` | 1 | Cancelled creation left the row pending and scheduled it despite the occupied capacity slot. |
| `...::test_normal_child_workflow_inherits_parent_output_policy` | 1 | Normal child execution returned `forbidden` unblocked; the tool-context control passed. |
| `...::test_deferred_eval_completed_checkpoint_resume_preserves_judgment` | 1 | Resume pruned the completed passthrough eval; no judge call, score, or threshold decision occurred. |
| `...::test_real_adk_explicit_join_waits_for_all_parallel_predecessors` | 1 | JoinNode emitted a dict that the downstream function node rejected because it requires `str`. |
| `...::test_reliability_settings_reject_booleans` | 3 | `retries`, `retryDelaySec`, and `timeoutSec` accepted `True`. |
| `...::test_reliability_settings_reject_non_finite_numbers` | 15 | Numeric and string NaN/infinity values were accepted across all three fields. |
| `test_guardrail_eval_contract.py::test_unresolved_node_policy_fails_before_production_side_effect` | 2 | Missing and cross-tenant policies allowed the HTTP action; cross-tenant execution completed and the missing-policy run failed only afterward. |
| `...::test_malformed_legacy_token_budget_is_ignored` | 1 | `int("not-a-number")` raised `ValueError`. |
| `test_mcp_contract.py::test_mcp_oversized_body_is_rejected_before_initialization` | 1 | An initialize body over 4 MiB returned HTTP 200; the test requires only a controlled 4xx, not an invented status. |
| `...::test_mcp_hostile_host_and_origin_are_rejected_before_lookup_or_run` | 2 | Hostile Host and Origin reached lookup/invoke and returned HTTP 200; no specific 421/403 contract is asserted. |
| `...::test_sdk_tool_cache_cannot_validate_deployment_b_with_deployment_a_schema` | 1 | Deployment B's call was validated using deployment A's cached same-named schema and reached invoke. |
| `...::test_short_secret_cannot_leak_inside_a_cached_descriptor_schema` | 1 | The actual configured four-character secret `tiny`, embedded in `prefix-tiny-suffix`, was cached without an error. |
| `...::test_undecryptable_mcp_secret_fails_during_credential_resolution` | 1 | Decryption failure became a blank secret and resolution returned successfully. |
| `...::test_unsuccessful_terminal_invoke_is_an_mcp_error` | 2 | Failed and cancelled runs returned `isError=false`. |
| `...::test_running_invoke_text_does_not_claim_completion` | 1 | Running text said `finished with status 'running'`. |
| `...::test_stdio_bridge_sanitizes_invoke_errors[http_rejection]` | 1 | Raw non-200 response text returned the invoke-key canary. The transport-error control passes. |
| `...::test_stdio_reserved_workflow_arguments_are_rejected_or_preserved` | 3 | The stdio bridge also dropped all three reserved workflow values. |
| `test_security_contract.py::test_general_credential_write_requires_valid_encryption_key` | 2 | Missing and invalid keys persisted plaintext. This directly conflicts with the existing `test_credential_secret_plaintext_without_key`; that older test was not changed. |
| `...::test_non_string_secret_is_never_stored_or_returned_unmasked` + `...::test_non_string_secret_is_masked_when_listing_legacy_credential` | 3 | Integer/boolean secrets were stored or listed without masking. |
| `...::test_missing_explicit_provider_credential_does_not_use_ambient_key` + `...::test_undecryptable_explicit_provider_credential_does_not_use_ambient_key` | 2 | Missing and undecryptable explicit credentials resolved to the ambient provider key. |
| `...::test_chat_session_without_token_fingerprint_is_rejected` + `...::test_legacy_chat_session_dies_when_chat_token_rotates` | 2 | Correctly signed sessions without `th` reached invoke, including after rotation reset `revoked_at`. No account-key-signature rejection test exists. |
| `...::test_origin_changing_redirect_strips_sensitive_headers` | 4 | Cross-origin and HTTPS-downgrade redirects retained `X-Api-Key` and `Cookie` in buffered and streamed modes. Same-origin controls pass. |
| `...::test_user_plaintext_with_v1_prefix_round_trips` | 1 | User plaintext beginning `v1:` was treated as ciphertext rather than encrypted and recovered. |
| `...::test_redirect_body_is_not_buffered_beyond_max_body_bytes` | 1 | The redirect branch consumed its full body beyond the configured cap. |
| `...::test_human_approval_without_valid_run_identity_fails_closed` | 2 | Missing and malformed run identity auto-approved outside a node-test harness. |
| `test_api_contract.py::test_sqlite_run_tag_filter_treats_special_characters_literally` | 4 | `%` and `_` returned the decoy; exact quote and Unicode tags returned no rows. |
| `...::test_run_repair_cursor_traverses_all_rows_over_three_pages` | 1 | After fixing the seed, pages were `[3, 1]` instead of `[3, 3, 1]` because LIMIT precedes cursor filtering. |

### Removed or rewritten assertions

- The depth-40 MCP test was dropped: ordinary nested JSON returning 200 is not a reproduced depth defect. Missing depth bounds remain a P2 risk, not a claimed bug.
- The allowlisted-metadata DNS xfail was dropped. Exact `MCP_ALLOWED_HOSTS` entries are the trusted-local path; metadata/link-local rebinding is recorded as a contract risk, not an invented rejection requirement.
- Literal `untrusted`/`instruction` wording was removed. The passing ADK test instead proves hostile tool text stays in `function_response.response` and out of system/user instruction text.
- The synthetic validation-canary xfail was removed. A real `WorkflowUpdate` request now verifies the intended 422 envelope, stringified validator context, and echoed `input`.
- Invalid MCP Content-Type now expects the observed controlled HTTP 400 from SDK security middleware, not 415.
- Deferred `block` now pins the documented post-run failure: threshold metrics fail the run after graph consumption; no pre-downstream cancellation contract is invented.
- Fractional `tokens_per_run=1.5` acceptance is pinned. Owned empty policy has a separate clean-input success test; only missing/cross-tenant references remain xfailed.
- No test rejects account-key-signed chat sessions; `test_chat_session_api_key_fallback_still_works` remains the pinned contract.
- Remote changes fixed hosted reserved workflow arguments. All three cases passed unmarked, so their strict xfail and defect-register row were removed; the stdio bridge cases remain xfailed separately.
- Child tests now seed an owner-scoped workflow/version. The tool-context control passes; the normal-child policy defect still reproduces with valid data and retains its original marker.
- Sandbox fault injection scopes the 0.5s timeout only to the infinite call. Recovery still executes for real with both original assertions under the normal finite timeout; no test was skipped or deleted.

### Historical slow new tests observed during initial development

Durations vary substantially with host load; the largest observed setup/call values are listed rather than hidden. Existing slow tests are separate.

| Test | Observed setup | Observed call |
|---|---:|---:|
| MCP oversized body | 9.47 s | 44.80 s (later current-file run: 3.87 s / 2.27 s) |
| Workflow normal child policy | — | 9.49 s (later: 6.96 s) |
| Workflow delete-run cancellation | 4.30 s | 2.19 s (later: 3.06 s / 1.75 s) |
| Guardrail ordinary policy absent | — | 6.93 s |
| Guardrail ordinary policy present | — | 1.64 s |
| Guardrail unresolved-policy setup | 10.86 s | — |
| API repair pagination | 4.70 s | 5.36 s (later: 0.20 s) |
| API auth `PATCH /api/meta/ops-config` | 4.85 s | 1.31 s |
| ADK function-response policy, first run | 7.30 s | 3.27 s |
| Security missing-key setup | 6.52 s | 0.51 s |

## 6. Determinism, isolation, and dependencies

- Use fixed UUIDs and fixed timestamps; monkeypatch `time.time`, `time.monotonic`, or module clocks at the boundary. Seed any randomness; do not depend on wall-clock sleeps.
- New async coordination uses `asyncio.Event`, tasks, or thread barriers with bounded waits. **No new test contains `sleep()`.**
- LLM providers use the existing scripted ADK model or monkeypatched `generate_*` functions. No real model or live judge is called; `AEGIS_LIVE_LLM_TESTS=0`.
- External MCP/HTTP/DNS uses fake SDK sessions, local fake stdio servers already present, `httpx.MockTransport`/`ASGITransport`, and monkeypatched `getaddrinfo`. No third-party MCP server, SMTP, Slack, or public DNS is used by new tests.
- Persistence uses the existing isolated test DB or fresh in-memory/`tmp_path` SQLite with `StaticPool` where threads require it. Dependency overrides and module session factories are restored in `finally`.
- One behavior per test; parametrization is used only for the same behavior across inputs. Assertions target statuses, persisted rows, emitted events, side-effect counts, and consumer payloads rather than private call shapes wherever a public seam exists.
- **New project dependencies: none.** `freezegun`, `pytest-mock`, `respx`, and xdist are unnecessary. `coverage.py>=7,<8` is justified solely as an external measurement tool because no coverage package is installed; it is not added to runtime requirements. No `pytest-timeout` is added in this change.

## 7. Verification and coverage comparison

### How to run

No project dependency was added. Coverage.py is an external measurement tool only:

```bash
python -m pip install --target /tmp/aegis-test-tools 'coverage>=7,<8'
cd backend
export PYTHONPATH=/tmp/aegis-test-tools
export PYTHONUNBUFFERED=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
export GOOGLE_API_KEY=test-key MAX_CONCURRENT_RUNS=10 AEGIS_LIVE_LLM_TESTS=0

# Combined new tests (377) plus the 17 pre-existing ADK cases = 394 cases.
# Run twice with a different fresh DATABASE_URL each time.
DATABASE_URL=sqlite:////tmp/aegis-new-run.db python -m pytest -q --durations=0 \
  tests/test_api_contract.py \
  tests/test_agent_tools_runtime.py \
  tests/test_guardrail_eval_contract.py \
  tests/test_mcp_contract.py \
  tests/test_security_contract.py \
  tests/test_workflow_reliability_contract.py

# Complete hermetic suite with branch coverage.
DATABASE_URL=sqlite:////tmp/aegis-final.db python -m coverage run \
  --branch --source=app --data-file=/tmp/aegis-final-coverage.db \
  -m pytest -q --durations=0 \
  --deselect=tests/test_security_fixes.py::test_resolve_public_ip_returns_address_for_public_host
python -m coverage json --data-file=/tmp/aegis-final-coverage.db \
  -o /tmp/aegis-final-coverage.json
python -m coverage report --data-file=/tmp/aegis-final-coverage.db
```

The single deselection is the pre-existing real-DNS test. No new test performs real DNS, model, MCP, or other third-party calls. The baseline included that test, so the coverage comparison has that explicit caveat.

### Final results

| Check | Result |
|---|---|
| Combined final run 1 | **332 passed, 62 xfailed** in 21.60 s |
| Combined final run 2 | **332 passed, 62 xfailed** in 19.46 s |
| Post-fix full backend suite | **2170 passed, 7 skipped, 1 deselected, 63 xfailed** in 254.58 s |
| Fresh SQLite migration | Single head `044_dataset_case_ordinals`; passed in 13.02 s |
| Disposable PostgreSQL migration + PostgreSQL-only tests | Migration passed; **5 passed** in 19.86 s total |
| Frontend `typecheck` + `lint` | Passed in 41.10 s |
| Frontend production `build` | Passed in 90.74 s |
| Documentation site `site/render.py --check` | Passed |

The combined total is 394 cases: 377 new cases plus 17 pre-existing ADK cases. The full total is 2,241 collected tests. The 63 full-suite xfails are 62 new reproduced defects plus the one pre-existing strict xfail. The first integrated run had 12 failures; event fixtures, rerank dispatch, child fixtures, FastAPI extras, strict XPASS markers, and the sandbox fault-injection fixture were corrected before this green run. No strict XPASS remains. The baseline publication-fixture failure did not recur.

Databases already stamped with the unpushed local `038_roadmap_completion` or `039_dataset_case_ordinals` IDs require an explicit backed-up upgrade/stamp procedure or rebuild; blind stamping is unsafe. Fresh SQLite and PostgreSQL chains do not have that legacy-state problem. Downgrade does not restore retired pointer/chunk tables or revisions minted by `backfill_all`.

### Historical pre-merge coverage delta (d692818)

These measurements compare only the original test-suite commit with baseline `52ebd0e`; the subsequent 517-commit merge is outside this coverage measurement.

| Metric | Baseline | Final | Delta |
|---|---:|---:|---:|
| Coverage.py combined | 71.20% | 72.42% | +1.21 pp |
| Statements | 75.20% | 76.26% | +1.07 pp |
| Branches | 59.27% | 60.93% | +1.66 pp |
| Covered lines | 19,058 | 19,328 | +270 |
| Covered branches | 5,032 | 5,173 | +141 |

**[COVERAGE_DELTA.md](COVERAGE_DELTA.md) contains the before/after table for all 171 measured modules**, plus suite totals and the test-set caveat. Largest increases include `regression_alerts.py` (+40.35 pp), `sub_workflow.py` (+15.07 pp), `url_safety.py` (+13.75 pp), `schemas/workflow.py` (+13.70 pp), and `api/run_repairs.py` (+11.81 pp). Decreases include `job_queue.py` (-4.42 pp), `release_engine.py` (-1.57 pp), `run_worker.py` (-1.37 pp), and `evaluation_snapshots.py` (-0.73 pp). These are measured outcomes, not proof of causation for every module because order and timing vary.

### Slow tests and flakiness evidence

- **Every new test call was below 1 s in both post-merge combined runs.** The only call over 1 s was the pre-existing ADK parallel-tool test: 1.35 s and 1.37 s.
- Identical **332 passed / 62 xfailed** outcomes in both post-merge combined runs found no flaky outcome. No new test contains `sleep()`.
- Historical pre-merge maxima remain recorded in section 5 rather than being hidden; host load caused substantial variance.

### Top 5 uncovered risks

1. **Real multi-process behavior:** fresh SQLite/PostgreSQL migrations and five PostgreSQL-only tests pass, but worker capacity across processes, LISTEN/NOTIFY, approval delivery, JSONB tag parity, and populated upgrades remain unverified.
2. **Historical low-coverage execution and eval paths:** the pre-merge measurement recorded `eval_runner.py` 33.33%, `eval_preview.py` 30.77%, `api/run_repairs.py` 43.75%, `job_queue.py` 53.59%, `release_engine.py` 53.94%, and `run_worker.py` 56.16%. Out-of-band model-call accounting also remains incomplete.
3. **Reproduced defects remain open:** 62 new strict xfails cover tool-result guardrails, child plugin propagation, deferred-eval resume, credential fallback/encryption, MCP cache/body/origin behavior, redirect secrets, and pagination. These are documented defects, not passing behavior.
4. **Schema and migration depth:** fresh SQLite/PostgreSQL upgrades and metadata comparison pass. Old local revision IDs, nested credential-secret migration/downgrade, and populated upgrades still need explicit procedures and coverage.
5. **Alternate surfaces and contracts:** frontend/CLI behavior lacks equivalent tests; off-HTTP MCP discovery, SDK-version-sensitive tool caches, allowlisted DNS rebinding, generic invoke visitor-session isolation, Slack replay policy, and per-process rate-limit semantics need explicit product decisions.

## 8. Explicit exclusions and P2 follow-ups

1. **Real external systems:** live LLMs/judges, third-party MCP servers, public DNS, real Slack/SMTP/webhooks, and load/soak tests. Existing opt-in live tests remain opt-in.
2. **Postgres multi-process runtime:** real multi-worker capacity, LISTEN/NOTIFY, approval delivery, JSONB tag parity, and populated upgrades. Fresh migration and five PostgreSQL-only tests pass locally; add multi-process behavioral coverage before treating those paths as verified.
3. **Schema migration depth:** databases stamped with old local `038_roadmap_completion`/`039_dataset_case_ordinals` need an explicit backed-up procedure or rebuild. Nested credential-secret migration/downgrade, populated duplicate-version repair, and dataset backfills remain follow-ups.
4. **Frontend/CLI:** component and browser e2e, CLI subprocess matrix, and frontend coverage remain follow-ups. Merged frontend typecheck, lint, and production build pass.
5. **Contract decisions requiring product input:** off-HTTP unscoped MCP discovery; generic invoke visitor-session isolation; Slack teamless events and replay deduplication; per-process rate-limit semantics; production boot requirements for auth/encryption; account-key chat fallback (already pinned by an existing test and will not be contradicted).
6. **Performance and large data:** deep offsets, tied-timestamp/insert-during-pagination behavior, unbounded list endpoints, large schema/tool-count boundaries, and redirect/integration response-size soak tests.
7. **Lower-priority hardening:** Presidio outage matrix, guardrail preview parity, compile-cache isolation, every out-of-band model-call token account, approval post-commit notification race, HMAC query-string integrity, and long-tool-name descriptor alignment.
8. **Allowlisted MCP DNS rebinding:** exact allowlist entries intentionally permit trusted local servers. An allowlisted hostname later resolving to metadata/link-local addresses needs an explicit product decision and adversarial test; no rejection contract is asserted here.

