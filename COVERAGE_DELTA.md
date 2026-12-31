# Coverage delta

Historical pre-merge comparison: baseline `52ebd0e` versus test-suite commit `d692818`. The subsequent 517-commit merge changed production code and is outside these percentages.

## Test-set caveat

The baseline inventory run included the pre-existing real-DNS test. The final hermetic run deselected `tests/test_security_fixes.py::test_resolve_public_ip_returns_address_for_public_host` to honor the no-third-party-network constraint. Test order and timing also vary between runs, so module deltas are measured outcomes, not proof that every change was caused only by the new tests.

## Overall

| Metric | Baseline | Final | Delta |
|---|---:|---:|---:|
| Coverage.py combined | 71.20% | 72.42% | +1.21 pp |
| Statements | 75.20% | 76.26% | +1.07 pp |
| Branches | 59.27% | 60.93% | +1.66 pp |
| Covered lines | 19,058 | 19,328 | +270 |
| Missing lines | 6,286 | 6,016 | -270 |
| Covered branches | 5,032 | 5,173 | +141 |
| Missing branches | 3,458 | 3,317 | -141 |
| Measured files | 171 | 171 | 0 |

| Suite result | Baseline | Final |
|---|---|---|
| Passed | 1723 | 2017 |
| Failed | 1 | 0 |
| Skipped | 2 | 2 |
| Deselected | 0 | 1 |
| Xfailed | 1 | 66 |
| Wall time | 578.86 s | 359.38 s |

The final total includes 359 new cases and the real-DNS deselection. The baseline publication-fixture failure did not recur in the final full run; its cause remains undetermined.

## Every measured module

Values are Coverage.py combined percentages; delta is percentage points.

| Module | Before | After | Delta (pp) |
|---|---:|---:|---:|
| app/__init__.py | 100 | 100 | 0 |
| app/api/__init__.py | 100 | 100 | 0 |
| app/api/alerts.py | 52.17 | 52.17 | 0 |
| app/api/annotation.py | 90.6 | 90.6 | 0 |
| app/api/assist.py | 80.33 | 80.33 | 0 |
| app/api/chat.py | 85.06 | 85.06 | 0 |
| app/api/credentials.py | 81.65 | 81.65 | 0 |
| app/api/data_tables.py | 38.39 | 38.39 | 0 |
| app/api/datasets.py | 86.73 | 86.73 | 0 |
| app/api/eval_presets.py | 87.5 | 87.5 | 0 |
| app/api/event_webhooks.py | 81.61 | 81.61 | 0 |
| app/api/experiments.py | 74.84 | 74.84 | 0 |
| app/api/feedback.py | 91.49 | 91.49 | 0 |
| app/api/guardrail_policies.py | 79.81 | 81.73 | 1.92 |
| app/api/jobs.py | 36.36 | 36.36 | 0 |
| app/api/knowledge.py | 83.46 | 85.83 | 2.36 |
| app/api/knowledge_sources.py | 26.29 | 26.29 | 0 |
| app/api/mcp.py | 100 | 100 | 0 |
| app/api/meta.py | 90.48 | 90.48 | 0 |
| app/api/node_test.py | 94.59 | 94.59 | 0 |
| app/api/observability.py | 86.44 | 86.44 | 0 |
| app/api/platform.py | 82.9 | 82.9 | 0 |
| app/api/playground.py | 92.11 | 92.11 | 0 |
| app/api/plugins.py | 85.42 | 87.5 | 2.08 |
| app/api/prompts.py | 74.59 | 74.59 | 0 |
| app/api/releases.py | 48 | 48 | 0 |
| app/api/run_repairs.py | 31.94 | 43.75 | 11.81 |
| app/api/runs.py | 68.4 | 76.3 | 7.9 |
| app/api/templates.py | 90 | 90 | 0 |
| app/api/workflows.py | 65.79 | 65.79 | 0 |
| app/auth/__init__.py | 100 | 100 | 0 |
| app/auth/deps.py | 88 | 88 | 0 |
| app/config.py | 94.89 | 94.89 | 0 |
| app/data/__init__.py | 100 | 100 | 0 |
| app/data/templates.py | 100 | 100 | 0 |
| app/db/__init__.py | 100 | 100 | 0 |
| app/db/data_table_models.py | 100 | 100 | 0 |
| app/db/database.py | 90.91 | 90.91 | 0 |
| app/db/knowledge_models.py | 100 | 100 | 0 |
| app/db/marketplace_models.py | 100 | 100 | 0 |
| app/db/models.py | 99.19 | 99.19 | 0 |
| app/db/release_models.py | 100 | 100 | 0 |
| app/db/repair_models.py | 100 | 100 | 0 |
| app/http_client.py | 91.3 | 91.3 | 0 |
| app/logging_config.py | 93.1 | 93.1 | 0 |
| app/main.py | 94.55 | 95.76 | 1.21 |
| app/schemas/assist.py | 100 | 100 | 0 |
| app/schemas/credential.py | 88.64 | 88.64 | 0 |
| app/schemas/data_table.py | 78.57 | 78.57 | 0 |
| app/schemas/eval_preset.py | 96.67 | 96.67 | 0 |
| app/schemas/knowledge.py | 100 | 100 | 0 |
| app/schemas/knowledge_sources.py | 92.95 | 92.95 | 0 |
| app/schemas/marketplace.py | 78.69 | 78.69 | 0 |
| app/schemas/memory.py | 100 | 100 | 0 |
| app/schemas/node_test.py | 100 | 100 | 0 |
| app/schemas/prompt.py | 100 | 100 | 0 |
| app/schemas/release.py | 91.2 | 91.2 | 0 |
| app/schemas/repair.py | 79.67 | 79.67 | 0 |
| app/schemas/run.py | 100 | 100 | 0 |
| app/schemas/template.py | 100 | 100 | 0 |
| app/schemas/workflow.py | 80.82 | 94.52 | 13.7 |
| app/services/__init__.py | 100 | 100 | 0 |
| app/services/agent_tool_schema.py | 75 | 75 | 0 |
| app/services/agent_tools.py | 72.61 | 73.48 | 0.87 |
| app/services/alerts.py | 79.33 | 79.33 | 0 |
| app/services/annotation.py | 78.67 | 78.67 | 0 |
| app/services/approval_service.py | 86.8 | 86.8 | 0 |
| app/services/assist.py | 85.4 | 85.4 | 0 |
| app/services/async_tasks.py | 75.47 | 75.47 | 0 |
| app/services/audit.py | 83.33 | 83.33 | 0 |
| app/services/background_jobs.py | 76.6 | 76.6 | 0 |
| app/services/budgets.py | 85.48 | 85.48 | 0 |
| app/services/chat_session.py | 98.11 | 98.11 | 0 |
| app/services/checkpoints.py | 90.37 | 90.37 | 0 |
| app/services/code_runtime.py | 44.86 | 44.86 | 0 |
| app/services/code_sandbox.py | 83.76 | 83.76 | 0 |
| app/services/code_sandbox_worker.py | 59.65 | 59.65 | 0 |
| app/services/community_nodes.py | 15.28 | 15.28 | 0 |
| app/services/compiler.py | 80.58 | 83.63 | 3.04 |
| app/services/connectors.py | 14.04 | 14.04 | 0 |
| app/services/context_wrapper.py | 83.47 | 90.08 | 6.61 |
| app/services/credentials.py | 73.03 | 82.02 | 8.99 |
| app/services/cron_utils.py | 95.12 | 95.12 | 0 |
| app/services/crypto.py | 83.87 | 91.94 | 8.06 |
| app/services/data_table_nodes.py | 74.03 | 74.03 | 0 |
| app/services/data_table_service.py | 47.19 | 47.19 | 0 |
| app/services/dataset_service.py | 95.06 | 95.06 | 0 |
| app/services/deploy_descriptor.py | 90.77 | 90.77 | 0 |
| app/services/deployments.py | 91.09 | 91.09 | 0 |
| app/services/documents.py | 81.37 | 81.37 | 0 |
| app/services/embeddings.py | 79.05 | 79.05 | 0 |
| app/services/eval.py | 87.3 | 93.65 | 6.35 |
| app/services/eval_deterministic.py | 66.48 | 70.95 | 4.47 |
| app/services/eval_preset_service.py | 69.16 | 72.9 | 3.74 |
| app/services/eval_preview.py | 30.77 | 30.77 | 0 |
| app/services/eval_runner.py | 33.33 | 33.33 | 0 |
| app/services/evaluation_snapshots.py | 58.97 | 58.24 | -0.73 |
| app/services/event_bus.py | 56.02 | 56.02 | 0 |
| app/services/event_secrets.py | 100 | 100 | 0 |
| app/services/execution_manifests.py | 46.8 | 46.8 | 0 |
| app/services/executor.py | 67.11 | 73.95 | 6.84 |
| app/services/experiment_runner.py | 83.75 | 83.75 | 0 |
| app/services/expressions.py | 85.64 | 85.64 | 0 |
| app/services/graph_defaults.py | 98.36 | 98.36 | 0 |
| app/services/graph_validation.py | 88.67 | 88.67 | 0 |
| app/services/guardrail.py | 81.62 | 81.62 | 0 |
| app/services/guardrail_policy_plugin.py | 72.27 | 73.7 | 1.42 |
| app/services/guardrail_policy_templates.py | 85.71 | 85.71 | 0 |
| app/services/guardrail_presidio.py | 71.28 | 71.28 | 0 |
| app/services/integrations.py | 85.99 | 85.99 | 0 |
| app/services/invoke_runner.py | 79.35 | 79.35 | 0 |
| app/services/job_queue.py | 58.01 | 53.59 | -4.42 |
| app/services/kb_cache.py | 100 | 100 | 0 |
| app/services/knowledge_base.py | 85.31 | 85.31 | 0 |
| app/services/knowledge_jobs.py | 58.54 | 58.54 | 0 |
| app/services/knowledge_library.py | 50.35 | 50.35 | 0 |
| app/services/knowledge_provider_clients.py | 44.95 | 44.95 | 0 |
| app/services/knowledge_revisions.py | 74.5 | 74.5 | 0 |
| app/services/knowledge_sources.py | 6.07 | 6.07 | 0 |
| app/services/llm_providers/__init__.py | 67.76 | 68.36 | 0.6 |
| app/services/llm_providers/registry.py | 91.67 | 91.67 | 0 |
| app/services/mcp_client.py | 80.71 | 81.96 | 1.25 |
| app/services/mcp_server.py | 74.85 | 81.29 | 6.44 |
| app/services/node_handlers.py | 64.71 | 67.65 | 2.94 |
| app/services/node_registry.py | 91.3 | 91.3 | 0 |
| app/services/node_test.py | 74.52 | 74.52 | 0 |
| app/services/observability_events.py | 71.64 | 71.64 | 0 |
| app/services/observability_rollups.py | 74.85 | 74.85 | 0 |
| app/services/observability_service.py | 88.19 | 88.19 | 0 |
| app/services/online_sampling.py | 66.67 | 66.67 | 0 |
| app/services/otlp_ingest.py | 76.23 | 76.23 | 0 |
| app/services/output_schema.py | 47.17 | 47.17 | 0 |
| app/services/persistent_memory.py | 59.8 | 59.8 | 0 |
| app/services/plugin_marketplace.py | 76.27 | 76.27 | 0 |
| app/services/prompt_service.py | 90.14 | 90.14 | 0 |
| app/services/quality_alerts.py | 100 | 100 | 0 |
| app/services/quality_metrics.py | 72.82 | 72.82 | 0 |
| app/services/rag_metrics.py | 56.41 | 56.41 | 0 |
| app/services/rate_limit.py | 80.83 | 86.67 | 5.83 |
| app/services/regex_safety.py | 70.98 | 70.98 | 0 |
| app/services/regression_alerts.py | 28.07 | 68.42 | 40.35 |
| app/services/release_engine.py | 55.51 | 53.94 | -1.57 |
| app/services/retention.py | 90.63 | 90.63 | 0 |
| app/services/retrieval.py | 77.5 | 77.5 | 0 |
| app/services/rollup_backfill.py | 0 | 0 | 0 |
| app/services/routing_models.py | 100 | 100 | 0 |
| app/services/run_authoring.py | 92.13 | 92.13 | 0 |
| app/services/run_concurrency.py | 66.67 | 66.67 | 0 |
| app/services/run_filters.py | 66.67 | 66.67 | 0 |
| app/services/run_repair.py | 56.65 | 56.65 | 0 |
| app/services/run_worker.py | 57.53 | 56.16 | -1.37 |
| app/services/sandbox_staging.py | 67.59 | 67.59 | 0 |
| app/services/schedule_info.py | 100 | 100 | 0 |
| app/services/schedule_sync.py | 85 | 85 | 0 |
| app/services/schedule_worker.py | 73.67 | 73.67 | 0 |
| app/services/search.py | 58.49 | 58.49 | 0 |
| app/services/startup.py | 91.27 | 91.27 | 0 |
| app/services/sub_workflow.py | 68.04 | 83.11 | 15.07 |
| app/services/time_utils.py | 72.73 | 72.73 | 0 |
| app/services/token_tracker.py | 90.55 | 90.55 | 0 |
| app/services/trace_insights.py | 87.27 | 87.27 | 0 |
| app/services/trace_plugin.py | 91.46 | 91.46 | 0 |
| app/services/tracing.py | 83.87 | 84.54 | 0.67 |
| app/services/url_safety.py | 50.52 | 64.26 | 13.75 |
| app/services/vector_search.py | 55.32 | 55.32 | 0 |
| app/services/vector_stores.py | 67.82 | 67.82 | 0 |
| app/services/webhook.py | 85.19 | 85.19 | 0 |
| app/services/workflow_capabilities.py | 100 | 100 | 0 |
| app/services/workflow_context.py | 90.91 | 90.91 | 0 |
| app/services/workflow_import.py | 91.4 | 91.4 | 0 |
| app/services/workflow_versions.py | 91.38 | 91.38 | 0 |
