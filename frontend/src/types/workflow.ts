export type ConditionOperator =
  | "eq"
  | "neq"
  | "contains"
  | "not_contains"
  | "empty"
  | "not_empty"
  | "gt"
  | "lt";

export interface StructuredCondition {
  left: string;
  operator: ConditionOperator;
  right?: string;
}

export interface InputFieldDef {
  key: string;
  type?: "string" | "number" | "boolean";
  default?: string;
  required?: boolean;
}

export type NodeType =
  | "trigger"
  | "end"
  | "input_schema"
  | "if"
  | "switch"
  | "filter"
  | "set_fields"
  | "agent"
  | "supervisor"
  | "tool"
  | "evaluation"
  | "guardrail"
  | "router"
  | "classifier"
  | "join"
  | "summarizer"
  | "translator"
  | "extractor"
  | "transform"
  | "json_parse"
  | "delay"
  | "code"
  | "memory_store"
  | "memory_retrieve"
  | "kb_retrieve"
  | "human_approval"
  | "sub_workflow"
  | "integration"
  | "iteration"
  | "loop"
  | "table_upsert"
  | "table_lookup"
  | "table_delete"
  | "note"
  | "group"
  | `plugin:${string}:${string}`;

export type IntegrationType = "slack" | "discord" | "email" | "postgres" | "graphql" | "notion";
/** LLM provider ids for multi-provider agent/guardrail nodes. "google" uses the
 *  server env key; "ollama" is keyless (local daemon, base URL per node/env);
 *  the rest bind a same-typed credential. */
export type ProviderId =
  | "google"
  | "openai"
  | "anthropic"
  | "fireworks"
  | "openrouter"
  | "featherless"
  | "vercel"
  | "ollama";
/** Credential types for integrations, LLM providers, and MCP servers. */
export type CredentialType =
  | IntegrationType
  | Exclude<ProviderId, "google" | "ollama">
  | "oauth"
  | "mcp";

export type MCPServerConfig =
  | {
      transport: "streamable_http";
      url: string;
      headers: Record<string, string>;
    }
  | {
      transport: "stdio";
      command: string;
      args: string[];
      env: Record<string, string>;
    };

export interface MCPToolDescriptor {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown> | null;
}

export interface MCPToolsResponse {
  tools: MCPToolDescriptor[];
  discovered_at: string | null;
}
export type IterationMode = "sequential" | "parallel";
export type IterationErrorMode = "fail" | "skip";

export interface KbDocument {
  id: string;
  title?: string;
  text: string;
}
export type TriggerType = "manual" | "webhook" | "schedule";
export type ToolType = "calculator" | "search" | "http";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type SummaryStyle = "concise" | "detailed" | "bullet";
export type SearchProvider = "google" | "exa" | "duckduckgo";
export type GuardrailFailBehavior = "block" | "warn" | "mask" | "fallback" | "route";
export type EvalExecutionMode = "parallel" | "inline";
export type EvalType =
  | "llm"
  | "exact"
  | "substring"
  | "regex"
  | "embedding"
  | "json_schema"
  | "numeric";
export type GuardrailMode = "input" | "output";
/** Which side(s) of every agent's model call a workflow-level policy guards. */
export type WorkflowGuardrailMode = "input" | "output" | "both";
export type EvalPresetId = "rag_quality" | "support_tone" | "code_safety";

export type GuardrailType =
  | "rules"
  | "llm"
  | "presidio"
  | "prompt_injection"
  | "moderation"
  | "json_schema";
export type EvalFailBehavior = "none" | "warn" | "block";

export interface GuardrailRules {
  guardrail_type?: GuardrailType;
  llm_instruction?: string;
  blocked_keywords?: string[];
  required_keywords?: string[];
  blocked_patterns?: string[];
  pattern?: string;
  min_length?: number;
  max_length?: number;
  detect_pii?: boolean;
  pii_engine?: "regex" | "presidio";
  presidio_entities?: string[];
  presidio_language?: string;
  moderation_instruction?: string;
  moderation_threshold?: number;
  moderation_thresholds?: Partial<
    Record<"toxicity" | "hate" | "violence" | "self_harm" | "sexual", number>
  >;
  /** Structured-output guardrail: JSON Schema (as JSON text) + bounded re-ask. */
  json_schema?: string;
  reask?: boolean;
  max_retries?: number;
  fail_behavior?: GuardrailFailBehavior;
  fallback_value?: string;
  pass_route?: string;
  failure_route?: string;
  mode?: GuardrailMode;
  /** LLM provider/model for LLM-backed guardrail engines (llm, prompt_injection,
   *  moderation). Defaults to "google" when unset; a same-typed credential is
   *  bound via the node's credentialId/credentialName. */
  guardrail_provider?: string;
  guardrail_model?: string;
}

/**
 * A node-anchored comment (annotation). Single-user product, so there is no
 * author field; `createdAt` is an ISO 8601 string. Persisted on node.data and
 * round-tripped through the normal graph save (the backend tolerates the key).
 */
export interface NodeComment {
  id: string;
  text: string;
  createdAt: string;
}

/** Reusable canvas declarations or cached tools from a named MCP credential. */
export type AgentToolReference =
  | { kind: "node"; nodeId: string; requireApproval?: boolean; description?: string }
  | { kind: "mcp"; credentialId: string; toolName: string; requireApproval?: boolean }
  | { kind: "workflow"; workflowId: string; description?: string; inputTemplate?: string; requireApproval?: boolean };

export interface NodeData extends Record<string, unknown> {
  label: string;
  nodeType: NodeType;
  triggerType?: TriggerType;
  /** Cron entries for a schedule trigger — one workflow can carry N schedules.
   *  (Legacy graphs carry a lone ``scheduleCron`` string; the backend and the
   *  inspector both read it as a single-element list and rewrite on save.) */
  scheduleCrons?: string[];
  /** Workflow-level guardrail policy (applied to every agent's model I/O via an
   *  ADK plugin). Stored on the trigger node so it round-trips with the graph. */
  workflowGuardrailPolicyId?: string;
  workflowGuardrailMode?: WorkflowGuardrailMode;
  endDescription?: string;
  inputFields?: InputFieldDef[];
  ifCondition?: StructuredCondition;
  filterCondition?: StructuredCondition;
  switchValue?: string;
  switchCases?: string[];
  switchDefault?: string;
  setFields?: Record<string, string>;
  instruction?: string;
  /** Optional registry prompt binding. When set, the backend resolves the
   *  versioned template as this node's instruction at run time; the inline
   *  `instruction` remains the fallback when unset. */
  promptRef?: { prompt_id: string; version?: number };
  /** LLM provider for LLM-family nodes (agent/router/classifier/summarizer/
   *  translator/extractor/evaluation). Defaults to "google" when unset. */
  provider?: string;
  /** @deprecated legacy key from the earlier multi-provider work; still read as
   *  a fallback by the backend resolver. Prefer `provider`. */
  modelProvider?: ProviderId;
  /** Model id for the selected provider; blank lets the backend pick a
   *  per-provider default. */
  model?: string;
  /** Optional function-calling tools; no tools preserves single-shot execution. */
  tools?: AgentToolReference[];
  /** Maximum model responses containing function-call batches; defaults to 8. */
  maxToolIterations?: number;
  /** Cumulative reported prompt, completion and thinking tokens, including nested calls. Defaults to 8192. */
  tokenBudget?: number;
  /** Supervisor cap on specialist/workflow calls in one node invocation. */
  maxDelegations?: number;
  toolType?: ToolType;
  searchProvider?: SearchProvider;
  criteria?: string;
  evalPreset?: EvalPresetId | string;
  evalThreshold?: number;
  evalFailBehavior?: EvalFailBehavior;
  evalExecutionMode?: EvalExecutionMode;
  evalType?: EvalType;
  evalExpected?: string;
  evalPattern?: string;
  evalBaseline?: string;
  evalSimilarityThreshold?: number;
  evalTolerance?: number;
  evalCustomPresetId?: string;
  scoreWeights?: Record<string, number>;
  routes?: string[];
  categories?: string[];
  rules?: GuardrailRules;
  // LLM presets
  summaryStyle?: SummaryStyle;
  targetLanguage?: string;
  extractFields?: string[];
  // Data transforms
  template?: string;
  jsonPath?: string;
  delaySeconds?: number;
  // HTTP tool
  httpMethod?: HttpMethod;
  httpUrl?: string;
  httpHeaders?: Record<string, string>;
  httpBody?: string;
  // Code / memory / RAG
  code?: string;
  memoryNamespace?: string;
  memoryKey?: string;
  memoryValue?: string;
  memoryPersistent?: boolean;
  kbQuery?: string;
  kbDocuments?: KbDocument[];
  kbTopK?: number;
  kbSource?: "inline" | "workflow" | "library";
  kbMethod?: "embedding" | "bm25" | "tfidf" | "keyword" | "hybrid" | "library";
  knowledgeBaseId?: string;
  outputSchema?: Record<string, unknown> | string;
  loopCondition?: StructuredCondition;
  loopBody?: string;
  maxIterations?: number;
  approvalReview?: string;
  approvalAssignee?: string;
  escalationTimeoutSeconds?: number;
  approvalNotifications?: Array<{
    channel: "slack" | "email";
    credentialId?: string;
    credentialName?: string;
  }>;
  subWorkflowId?: string;
  subWorkflowInput?: string;
  // Iteration (loop over a resolved list; runs a per-item template or a
  // sub-workflow). itemsExpression resolves to a JSON array (else newline-split).
  itemsExpression?: string;
  itemTemplate?: string;
  iterationMode?: IterationMode;
  maxItems?: number;
  onItemError?: IterationErrorMode;
  tableId?: string;
  tableName?: string;
  tableKey?: string;
  tableFields?: Record<string, string>;
  tableMerge?: boolean;
  integrationType?: IntegrationType;
  credentialId?: string;
  credentialName?: string;
  integrationMessage?: string;
  integrationSubject?: string;
  integrationBody?: string;
  integrationQuery?: string;
  graphqlUrl?: string;
  graphqlQuery?: string;
  graphqlVariables?: string;
  notionOperation?: "search" | "read_page" | "read_block";
  notionQuery?: string;
  notionPageId?: string;
  notionBlockId?: string;
  notionPageSize?: number;
  /** Installed declarative package provenance. Runtime adapters are resolved server-side. */
  pluginType?: string;
  pluginId?: string;
  pluginSlug?: string;
  pluginVersion?: string;
  pluginConfig?: Record<string, unknown>;
  // Annotation
  noteText?: string;
  /** Node-anchored comments (annotations). Additive: persisted in graph JSON as
   *  an unknown data key the backend tolerates, so it round-trips via save. */
  comments?: NodeComment[];
  // Grouping frame (nodeType "group"): the frame's rendered size, persisted in
  // data so it round-trips through the normal graph save (node.style is not
  // serialized). Members carry `parentId` on the node, not here.
  groupWidth?: number;
  groupHeight?: number;
  /** Grouping frame: presentational collapse state. Persisted (backend tolerates
   *  extra keys) so it round-trips, but it only drives a DISPLAY transform in the
   *  canvas — the saved node/edge structure is identical collapsed vs expanded. */
  collapsed?: boolean;
  // Reliability policy (function-style nodes: tool, http, code, integrations, data)
  retries?: number;
  retryDelaySec?: number;
  timeoutSec?: number;
}
export function triggerCronEntries(data: NodeData): string[] {
  const list = data.scheduleCrons;
  if (Array.isArray(list)) {
    return list.map((cron) => String(cron).trim()).filter(Boolean);
  }
  // Legacy single-cron graphs — rewritten to scheduleCrons on next save.
  const legacy = data["scheduleCron"];
  return typeof legacy === "string" && legacy.trim() ? [legacy.trim()] : [];
}


export interface Credential {
  id: string;
  name: string;
  type: CredentialType;
  config: Record<string, unknown>;
  created_at: string;
  updated_at?: string;
}

/** One provider entry of the GET /api/meta/models catalog. */
export interface ModelCatalogEntry {
  provider: ProviderId;
  label: string;
  /** False when the server has no API key for this provider. */
  configured: boolean;
  default: string;
  models: string[];
}

export interface WorkflowGraph {
  nodes: Array<{
    id: string;
    type?: string;
    position: { x: number; y: number };
    data: NodeData;
    /** React Flow grouping: id of the containing "group" frame, if any. The
     *  backend tolerates this passthrough; positions are parent-relative when set. */
    parentId?: string;
  }>;
  edges: Array<{
    id: string;
    source: string;
    target: string;
    label?: string;
    data?: { route?: string };
  }>;
}

export interface Workflow {
  id: string;
  name: string;
  description?: string | null;
  webhook_url?: string | null;
  created_at: string;
  updated_at: string;
  latest_version?: WorkflowVersion | null;
  draft_version?: WorkflowVersion | null;
  draft_revision?: number;
}

export interface WorkflowVersion {
  id: string;
  workflow_id: string;
  version_number: number;
  graph_json: WorkflowGraph;
  created_at: string;
  graph_hash?: string | null;
  version_kind?: string;
  draft_revision?: number | null;
  is_draft?: boolean;
}

export interface WorkflowVersionListItem {
  id: string;
  workflow_id: string;
  version_number: number;
  created_at: string;
  node_count: number;
  version_kind?: string;
}

export interface WorkflowListItem {
  id: string;
  name: string;
  description?: string | null;
  created_at: string;
  updated_at: string;
  version_count: number;
  latest_version_number?: number | null;
  published?: boolean;
  is_external?: boolean;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  graph_json: WorkflowGraph;
  /** Provenance (MVP 2): built-ins report null author / 0 usage. */
  author?: string | null;
  usage_count?: number;
  created_at?: string | null;
  builtin?: boolean;
}

export interface EvalPreset {
  id: string;
  label: string;
  criteria: string;
  instruction?: string;
  score_weights?: Record<string, number>;
  source?: "builtin" | "custom";
  eval_type?: EvalType;
}

export interface EvalScores {
  faithfulness?: number;
  helpfulness?: number;
  relevance?: number;
  toxicity?: number;
  aggregate_score?: number;
  reasoning?: string;
}

export interface EvalHistoryEntry {
  run_id: string;
  created_at: string;
  status: string;
  input_text: string;
  scores: EvalScores & { scores?: EvalScores[] };
  eval_passed?: boolean | null;
  eval_aggregate?: number | null;
  guardrail_blocked?: boolean;
}

export interface RunCompareResponse {
  run_a_id: string;
  run_b_id: string;
  run_a_scores: EvalScores | null;
  run_b_scores: EvalScores | null;
  delta: Record<string, number | null>;
  run_a_output: string | null;
  run_b_output: string | null;
  run_a_version: number | null;
  run_b_version: number | null;
}

export interface NodeResult {
  id: string;
  node_id: string;
  node_type: string;
  node_label: string;
  status: string;
  output?: string | null;
  evaluation_scores?: Record<string, unknown> | null;
  guardrail_status?: string | null;
  latency_ms?: number | null;
  token_usage?: Record<string, unknown> | null;
}

export interface WorkflowRun {
  id: string;
  workflow_version_id: string;
  workflow_id?: string | null;
  status: string;
  input_text: string;
  final_output?: string | null;
  metrics_json?: Record<string, unknown> | null;
  started_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  node_results?: NodeResult[];
}

export interface RunListItem {
  id: string;
  workflow_version_id: string;
  workflow_id?: string | null;
  workflow_name?: string | null;
  status: string;
  input_text: string;
  final_output?: string | null;
  created_at: string;
  completed_at?: string | null;
  eval_aggregate?: number | null;
  eval_passed?: boolean | null;
  guardrail_blocked?: boolean;
  session_id?: string | null;
  tags?: string[];
}

/** A multi-turn session: recent runs grouped by session_id. */
export interface RunSession {
  session_id: string;
  run_count: number;
  status_counts: Record<string, number>;
  workflows: string[];
  first_run_at: string | null;
  last_run_at: string | null;
  last_run_id: string;
}
export interface LlmCall {
  id: string;
  node_id: string | null;
  model: string | null;
  prompt_text: string | null;
  completion_text: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  thinking_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number | null;
}

export interface DatasetSummary {
  id: string;
  workflow_id: string;
  name: string;
  item_count: number;
  revision: number;
  created_at: string | null;
}

export interface DatasetDetail extends DatasetSummary {
  items: Array<{
    id: string;
    input_text: string;
    expected_output: string | null;
    tags: Record<string, unknown> | null;
  }>;
}

export interface DatasetCopyResult {
  id: string;
  added: number;
  skipped: number;
}

export interface DraftedDatasetItem {
  input_text: string;
  expected_output: string | null;
  rationale: string;
}

export interface DraftedDataset {
  name: string;
  items: DraftedDatasetItem[];
}

export interface DraftedEvalPreset {
  /** Set when the draft picks an existing built-in rubric (no row to create). */
  builtin_preset_id: string | null;
  builtin_label: string | null;
  /** Custom-rubric fields, ready to POST /api/eval-presets. */
  name: string | null;
  label: string | null;
  criteria: string | null;
  instruction: string | null;
  score_weights: Record<string, number> | null;
  reason: string;
}

export interface DraftEvalSuiteResponse {
  dataset_suggestion: DraftedDataset;
  preset_suggestion: DraftedEvalPreset;
  notes: string[];
}

export interface FeedbackResult {
  id: string;
  dataset: {
    dataset_id: string;
    dataset_name: string;
    item_id: string;
    added: number;
    skipped: number;
  } | null;
  /** Set on thumbs-down: the run was also staged in the annotation queue. */
  annotation: { task_id: string; status: string } | null;
}

export interface ExperimentAggregate {
  version_id: string;
  items: number;
  failures: number;
  failure_rate: number;
  avg_eval: number | null;
  avg_latency_ms: number | null;
  total_cost_usd: number | null;
}

/** Per-model comparison row in a model-matrix experiment summary. */
export interface ExperimentMatrixEntry {
  provider: string;
  model: string;
  items: number;
  failures: number;
  failure_rate: number;
  avg_eval: number | null;
  avg_latency_ms: number | null;
  total_cost_usd: number | null;
  rows?: Array<Record<string, unknown>>;
  verdict?: {
    passed: boolean;
    eval_delta: number | null;
    failure_delta: number;
    reasons: string[];
  };
}

export interface Experiment {
  id: string;
  workflow_id: string;
  dataset_id: string;
  kind: "batch" | "regression";
  version_id: string;
  baseline_version_id: string | null;
  status: string;
  summary: {
    candidate?: ExperimentAggregate & { provider?: string; model?: string };
    baseline?: ExperimentAggregate;
    verdict?: {
      passed: boolean;
      eval_delta: number | null;
      failure_delta: number;
      reasons: string[];
    };
    /** Present when the experiment ran a model matrix (multi-model compare). */
    matrix?: ExperimentMatrixEntry[];
    rows?: Array<Record<string, unknown>>;
    error?: string;
  } | null;
  created_at: string | null;
  completed_at: string | null;
}

export interface RunFeedback {
  id: string;
  node_id: string | null;
  rating: number;
  comment: string | null;
  created_at: string | null;
}

export interface ObservabilityCosts {
  runs_scanned: number;
  latency_p50_ms: number | null;
  latency_p95_ms: number | null;
  total_cost_usd: number | null;
  total_tokens: number;
  top_workflows_by_cost: Array<{
    workflow: string;
    runs: number;
    cost_usd: number | null;
    failures: number;
  }>;
  version_eval_trend: Array<{
    workflow: string;
    versions: Array<{ version: number; avg_eval: number; runs: number }>;
  }>;
}

export interface ObservabilityErrors {
  clusters: Array<{
    signature: string;
    count: number;
    workflows: string[];
    last_seen: string | null;
    sample_run_id: string;
    members: Array<{ run_id: string; workflow_id: string; workflow_name: string }>;
  }>;
  failed_runs_scanned: number;
}

export interface AlertRule {
  id: string;
  workflow_id: string | null;
  metric: string;
  operator: string;
  threshold: number;
  window_minutes: number;
  /** "absolute" (value vs threshold) or "baseline" (value/baseline ratio vs threshold). */
  comparison: string;
  baseline_window_minutes: number | null;
  channel_url: string | null;
  enabled: boolean;
  last_fired_at: string | null;
}

export interface AlertEvent {
  id: string;
  rule_id: string;
  metric: string;
  value: number;
  message: string;
  fired_at: string | null;
}

export interface OpsConfig {
  retention_enabled: boolean;
  run_retention_days: number;
  online_eval_sample_rate: number;
  otel_enabled: boolean;
  otel_sample_rate: number;
  schedule_poll_seconds: number;
  max_concurrent_runs: number;
}
