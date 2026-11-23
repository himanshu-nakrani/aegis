import { apiRequest } from "@/lib/api";

export interface ReleasePolicy {
  configured: boolean;
  revision: number;
  policy: {
    dataset_id: string;
    evaluator_config: { evaluators: Array<{ key: string; eval_type: string; required: boolean; instruction?: string | null; criteria?: string | null; provider?: string | null; model?: string | null }>; aggregation_weights: Record<string, number> };
    thresholds: Record<string, number | boolean | null>;
    execution_safety: { mode: "read_only" };
    budget: Record<string, number | null>;
    max_age_seconds: number;
  } | null;
  config_hash: string | null;
}
export interface ReleaseCheck {
  id: string;
  status: "queued" | "running" | "passed" | "failed" | "inconclusive" | "cancelled";
  candidate_version_id: string;
  candidate_manifest_id: string;
  baseline_version_id: string | null;
  evaluation_snapshot_id: string;
  experiment_id: string;
  policy_revision: number;
  publication_generation: number;
  completed_at: string | null;
  expires_at: string | null;
  eligibility: "publishable" | "stale" | "expired" | "not_passed";
  publishable: boolean;
  reasons: Array<{ code: string; detail?: string }>;
  summary: { verdict?: string; violations?: Array<{ code: string; detail?: string }>; coverage?: Record<string, number>; candidate?: { average_score?: number | null; failure_rate?: number | null }; baseline?: { average_score?: number | null } };
}
export interface Manifest { id: string; workflow_version_id: string; content_hash: string; dependency_hash: string; graph_hash: string }

export const releaseApi = {
  policy: (id: string) => apiRequest<ReleasePolicy>(`/api/workflows/${id}/release-policy`),
  configure: (id: string, payload: Record<string, unknown>) => apiRequest<ReleasePolicy>(`/api/workflows/${id}/release-policy`, { method: "PUT", body: JSON.stringify(payload) }),
  startCheck: (workflowId: string, versionId: string, generation: number, policyRevision: number, idempotencyKey: string) => apiRequest<ReleaseCheck>(`/api/workflows/${workflowId}/release-checks`, { method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: JSON.stringify({ version_id: versionId, expected_publication_generation: generation, expected_policy_revision: policyRevision }) }),
  check: (workflowId: string, checkId: string) => apiRequest<ReleaseCheck>(`/api/workflows/${workflowId}/release-checks/${checkId}`),
  cancel: (workflowId: string, checkId: string) => apiRequest<ReleaseCheck>(`/api/workflows/${workflowId}/release-checks/${checkId}/cancel`, { method: "POST" }),
  checks: (workflowId: string) => apiRequest<{ items: ReleaseCheck[] }>(`/api/workflows/${workflowId}/release-checks`),
  items: (workflowId: string, checkId: string) => apiRequest<{ items: Array<{ snapshot_item_id: string; arm: string; outcome: string; execution_success: boolean | null; aggregate_score: number | null; incomplete_reason: string | null; error_code: string | null }> }>(`/api/workflows/${workflowId}/release-checks/${checkId}/items`),
};
export const releaseKeys = {
  policy: (id: string) => ["release-policy", id] as const,
  check: (id: string, checkId: string) => ["release-check", id, checkId] as const,
  items: (id: string, checkId: string) => ["release-items", id, checkId] as const,
};
