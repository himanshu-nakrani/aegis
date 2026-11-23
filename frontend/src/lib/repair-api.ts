import { authHeaders } from "@/lib/auth";
import type { WorkflowGraph, WorkflowVersion } from "@/types/workflow";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export class RepairApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldErrors: Array<{ node_id?: string; path?: string; message?: string }>;
  constructor(status: number, code: string, message: string, fieldErrors: RepairApiError["fieldErrors"] = []) {
    super(message);
    this.name = "RepairApiError";
    this.status = status;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

type ErrorDetail = { code?: string; message?: string; field_errors?: Array<{ node_id?: string; path?: string; message?: string }> };

function errorDetail(body: unknown): string | ErrorDetail | null {
  if (!body || typeof body !== "object" || !("detail" in body)) return null;
  const detail = body.detail;
  if (typeof detail === "string") return detail;
  if (!detail || typeof detail !== "object") return null;
  const value = detail as Record<string, unknown>;
  const fieldErrors: ErrorDetail["field_errors"] = [];
  if (Array.isArray(value.field_errors)) {
    for (const item of value.field_errors) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      fieldErrors.push({
        node_id: typeof row.node_id === "string" ? row.node_id : undefined,
        path: typeof row.path === "string" ? row.path : undefined,
        message: typeof row.message === "string" ? row.message : undefined,
      });
    }
  }
  return {
    code: typeof value.code === "string" ? value.code : undefined,
    message: typeof value.message === "string" ? value.message : undefined,
    field_errors: fieldErrors,
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<{ data: T; etag: string | null }> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...authHeaders(), ...(init?.headers || {}) },
  });
  const text = await response.text();
  let parsed: unknown = null;
  let validJson = !text;
  try {
    parsed = text ? JSON.parse(text) as unknown : null;
    validJson = true;
  } catch { validJson = false; }
  const detail = errorDetail(parsed);
  if (!response.ok) {
    const message = typeof detail === "string" ? detail : detail?.message || `Repair request failed (${response.status})`;
    throw new RepairApiError(response.status, typeof detail === "object" && detail?.code ? detail.code : "request_failed", message, typeof detail === "object" ? detail?.field_errors || [] : []);
  }
  if (!validJson) throw new RepairApiError(response.status, "invalid_response", "Repair API returned a non-JSON response.");
  return { data: parsed as T, etag: response.headers.get("etag") };
}

function key() { return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`; }
function mutateHeaders(etag?: string): Record<string, string> {
  return { "Idempotency-Key": key(), ...(etag ? { "If-Match": etag } : {}) };
}
async function mutation<T>(path: string, body: unknown, etag?: string): Promise<{ data: T; etag: string | null }> {
  return request<T>(path, { method: "POST", headers: mutateHeaders(etag), body: JSON.stringify(body) });
}

export interface EvidenceItem { evidence_id: string; available: boolean; reason?: string | null; content_hash?: string }
export interface RepairContext {
  context_id: string;
  ordinal: number;
  context_hash: string;
  preview: Record<string, unknown>;
  evidence_index: EvidenceItem[];
  omissions: Array<{ evidence_id: string; reason: string }>;
  provider: string;
  model: string;
  token_estimate: number;
  content_expires_at: string;
  revoked_at: string | null;
}
export interface PatchOperation {
  op: string;
  node_id?: string;
  edge_id?: string;
  field?: string;
  path?: string;
  after?: unknown;
  before?: unknown;
}
export interface RepairProposal {
  proposal_id: string;
  ordinal: number;
  base_version_id: string;
  base_graph_hash: string;
  proposed_graph_hash: string;
  proposed_graph: WorkflowGraph | null;
  origin: "manual" | "assistant";
  note: string;
  diagnosis: {
    observations?: Array<Record<string, unknown>>;
    hypotheses?: Array<Record<string, unknown>>;
    summary?: string;
    notes?: string[];
    what_cannot_be_established?: string;
  };
  diff: { operations: PatchOperation[]; added_node_ids: string[]; removed_node_ids: string[]; changed_node_ids: string[] };
  dependency_diff: Record<string, unknown>;
  evidence_refs: EvidenceItem[];
}
export interface ValidationResult {
  status: string;
  classification: "improved" | "validated_recovery" | "already_satisfied" | "regressed" | "target_not_met" | "incomplete" | string;
  complete: boolean;
  passed?: boolean;
  adoptable?: boolean;
  reasons?: Array<string | { message?: string }>;
  coverage?: Record<string, unknown>;
  focal?: Record<string, unknown>;
  regression?: Record<string, unknown>;
  base?: Record<string, unknown>;
  candidate?: Record<string, unknown>;
  items?: Array<Record<string, unknown>>;
  summary?: Record<string, unknown> | null;
}
export interface RepairValidation {
  validation_id: string;
  experiment_id: string;
  evaluation_snapshot_id: string;
  base_manifest_id: string;
  candidate_manifest_id: string;
  focal_case_id: string;
  decision_policy_hash: string;
  result: ValidationResult | null;
  acknowledge_reasons_hash: string | null;
  adoption: { validated: boolean; unvalidated_requires: string[] };
}
export interface Repair {
  id: string;
  workflow_id: string;
  source_run_id: string | null;
  source: { status: string; observed_version_id?: string; observed_version_number?: number; historical_configuration_note?: string };
  base_version_id: string;
  base_version_number: number | null;
  base_graph_hash: string;
  base_draft_revision: number;
  current_draft_version_id: string | null;
  current_draft_revision: number;
  published_version_id: string | null;
  candidate_version_id: string | null;
  candidate_version_number: number | null;
  revision: number;
  state: string;
  base_stale: boolean;
  adopted_at: string | null;
  adoption_mode: "validated" | "unvalidated" | null;
  capabilities: Record<string, boolean>;
  limits: Record<string, number>;
  context_inventory: {
    inventory_revision?: string;
    evidence_index?: EvidenceItem[];
    current_base?: { nodes: Array<{ id: string; config: Record<string, unknown> }> };
    current_base_fields?: Record<string, unknown>;
    session_turns?: Record<string, unknown>;
    retrieved_sources?: Record<string, unknown>;
    warnings?: string[];
    unavailable?: string;
  };
  active_context: RepairContext | null;
  active_proposal: RepairProposal | null;
  selected_validation_id: string | null;
  base_version: WorkflowVersion | null;
  candidate_version: WorkflowVersion | null;
  manifests: { base_manifest_id: string; candidate_manifest_id: string } | null;
  validations: RepairValidation[];
  job: { id: string; status: string; error: string | null; result?: Record<string, unknown> } | null;
}
export interface OpenRepairInput { source_run_id: string; base_version_id: string; expected_draft_revision: number }
export interface ContextInput {
  include: { input: boolean; final_output: boolean; terminal_status: boolean; failed_node_error: boolean; node_ids: string[]; session_turn_ids: string[]; retrieved_source_ids: string[]; focal_expectation: boolean };
  redactions: Array<{ evidence_id: string; start: number; end: number }>;
  provider: string;
  model: string;
  focal_expectation?: string | null;
}
export interface ManualProposalInput {
  base_version_id: string;
  base_graph_hash: string;
  proposed_graph: WorkflowGraph;
  source_proposal_id?: string;
  note: string;
  detach_prompt_node_ids?: string[];
}
export interface ValidationInput {
  expected_draft_revision: number;
  experiment: {
    workflow_id: string;
    kind: "regression";
    purpose: "repair_validation";
    evaluation_snapshot_id: string;
    candidate_manifest_id: string;
    baseline_manifest_id: string;
    validation_policy: Record<string, number | boolean>;
    execution_safety: { mode: "read_only" | "fixtures"; fixture_set_id: string | null };
    budget: { max_total_tokens: number; max_total_cost_usd: number | null; timeout_seconds: number };
  };
  focal_policy: { focal_min_score: number; focal_min_improvement: number };
  snapshot: {
    dataset_id: string;
    expected_dataset_revision: number;
    evaluator_config: Record<string, unknown>;
    supplemental_cases: Array<Record<string, unknown>>;
    focal_case_id?: string;
  };
  execution_consent: { execute_cases: boolean; send_exact_execution_preview: boolean; categories: string[] };
}

export const repairApi = {
  open: (body: OpenRepairInput) => mutation<Repair>("/api/run-repairs", body),
  get: (repairId: string) => request<Repair>(`/api/run-repairs/${repairId}`),
  createContext: (repairId: string, body: ContextInput, etag: string) => mutation<RepairContext & { revision: number }>(`/api/run-repairs/${repairId}/contexts`, body, etag),
  diagnose: (repairId: string, context: RepairContext, instruction: string, etag: string) => mutation<{ job_id: string; state: string; revision: number }>(`/api/run-repairs/${repairId}/diagnoses`, {
    context_id: context.context_id, context_hash: context.context_hash, instruction,
    consent: { send_selected_context: true, max_total_tokens: 12000, timeout_seconds: 90 },
  }, etag),
  createProposal: (repairId: string, body: ManualProposalInput, etag: string) => mutation<RepairProposal & { revision: number }>(`/api/run-repairs/${repairId}/proposals`, body, etag),
  createCandidate: (repairId: string, repair: Repair, etag: string) => mutation<{ candidate_version_id: string; revision: number }>(`/api/run-repairs/${repairId}/candidates`, {
    proposal_id: repair.active_proposal?.proposal_id,
    reviewed_graph_hash: repair.active_proposal?.proposed_graph_hash,
    expected_base_version_id: repair.base_version_id,
    expected_draft_revision: repair.base_draft_revision,
    confirm_unpublished_candidate: true,
  }, etag),
  createValidation: (repairId: string, body: ValidationInput, etag: string) => mutation<{ validation_id: string; experiment_id: string; revision: number }>(`/api/run-repairs/${repairId}/validations`, body, etag),
  getValidation: (repairId: string, validationId: string) => request<RepairValidation>(`/api/run-repairs/${repairId}/validations/${validationId}`),
  cancel: (repairId: string, operation: "diagnosis" | "validation" | "all", etag: string) => mutation<{ state: string; revision: number }>(`/api/run-repairs/${repairId}/cancel`, { operation }, etag),
  rebase: (repairId: string, repair: Repair, etag: string) => mutation<Repair>(`/api/run-repairs/${repairId}/rebase`, {
    base_version_id: repair.current_draft_version_id, expected_draft_revision: repair.current_draft_revision,
  }, etag),
  adopt: (repairId: string, repair: Repair, mode: "validated" | "unvalidated", validation: RepairValidation | null, etag: string) => mutation<{ draft_version_id: string; adoption_mode: string }>(`/api/run-repairs/${repairId}/adopt`, {
    candidate_version_id: repair.candidate_version_id,
    validation_id: validation?.validation_id || null,
    expected_draft_revision: repair.base_draft_revision,
    mode,
    acknowledge_no_publish: true,
    ...(mode === "unvalidated" ? { acknowledge_reasons_hash: validation?.acknowledge_reasons_hash } : {}),
  }, etag),
};
