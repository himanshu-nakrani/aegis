import { ApiRequestError } from "@/lib/api";
import { authHeaders } from "@/lib/auth";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export type Provider = "google_drive" | "notion" | "s3";

export interface ConnectorCapability {
  available: boolean;
  unavailable_reason: string | null;
  limits: Record<string, number>;
  supported_mimes?: string[];
  oauth_testing_mode?: boolean;
}

export interface KnowledgeConnection {
  id: string;
  provider: Provider;
  status: "connected" | "reauth_required" | "disconnecting" | "disconnected";
  email_display: string | null;
  display_name: string | null;
  credential_generation: number;
  access_expires_at: string | null;
  attached_source_count: number;
  last_auth_error_code: string | null;
}

export interface KnowledgeSourceRoot {
  id: string;
  remote_file_id: string;
  root_kind: string;
  recursive: boolean;
  display_name: string | null;
  drive_id: string | null;
  config_generation: number;
  removed_at: string | null;
}

export interface KnowledgeSource {
  id: string;
  knowledge_base_id: string;
  connection_id: string;
  provider: Provider;
  connection_label: string | null;
  status: string;
  paused: boolean;
  access_status: "allowed" | "expired" | "denied";
  config_generation: number;
  access_epoch: number;
  active_job_id: string | null;
  next_sync_at: string | null;
  next_access_check_at: string | null;
  last_content_checked_at: string | null;
  last_content_changed_at: string | null;
  last_reconciled_at: string | null;
  last_error_code: string | null;
  disconnected_at: string | null;
  freshness_status: "fresh" | "stale" | "unknown";
  counts: Record<string, number>;
  roots: KnowledgeSourceRoot[];
}

export interface SyncJob {
  job_id: string;
  source_id: string;
  status: string;
  mode: "full" | "incremental";
  phase: string;
  counts: Record<string, number>;
  revision_id: string | null;
  error_code: string | null;
  cancel_requested_at: string | null;
  started_at: string;
  completed_at: string | null;
}

export interface KnowledgeRevision {
  id: string;
  sequence: number;
  content_hash: string;
  member_count: number;
  chunk_count: number;
  created_at: string;
  sealed_at: string;
  active: boolean;
  access_status: string;
}

export interface SecretConnectionInput {
  provider: "notion" | "s3";
  display_name?: string;
  token?: string;
  access_key_id?: string;
  secret_access_key?: string;
  session_token?: string;
  bucket?: string;
  region?: string;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
      ...(options.headers || {}),
    },
  });
  if (!response.ok) {
    let message = "";
    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      const detail = parsed.detail;
      message = typeof detail === "string" ? detail : detail?.message || text;
    } catch {
      message = text;
    }
    throw new ApiRequestError(response.status, message || `Request failed: ${response.status}`);
  }
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

function idempotencyKey(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export const knowledgeSourceApi = {
  capabilities: () => request<Record<Provider, ConnectorCapability>>("/api/knowledge/connectors"),
  connections: () => request<KnowledgeConnection[]>("/api/knowledge/connections"),
  startGoogleOAuth: (knowledgeBaseId: string, reconnectConnectionId?: string) =>
    request<{ attempt_id: string; authorization_url: string; expires_at: string }>(
      "/api/knowledge/connections/google-drive/oauth/start",
      {
        method: "POST",
        body: JSON.stringify({
          knowledge_base_id: knowledgeBaseId,
          reconnect_connection_id: reconnectConnectionId,
        }),
      }
    ),
  completeGoogleOAuth: (attemptId: string) =>
    request<KnowledgeConnection>(
      `/api/knowledge/connections/google-drive/oauth/${attemptId}/complete`,
      { method: "POST", body: "{}" }
    ),
  createSecretConnection: (payload: SecretConnectionInput) =>
    request<KnowledgeConnection>("/api/knowledge/connections", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  disconnectConnection: (connection: KnowledgeConnection) =>
    request<{ status: string; affected_source_count: number; remote_revocation_status: string }>(
      `/api/knowledge/connections/${connection.id}`,
      { method: "DELETE", headers: { "If-Match": String(connection.credential_generation) } }
    ),
  sources: (baseId: string) =>
    request<{ items: KnowledgeSource[] }>(`/api/knowledge/${baseId}/sources`),
  createSource: (
    baseId: string,
    payload: {
      connection_id: string;
      roots: Array<{
        remote_id: string;
        kind: "auto" | "file" | "folder" | "page" | "prefix";
        recursive: boolean;
        drive_id?: string;
      }>;
      excluded_file_ids: string[];
    }
  ) =>
    request<{ source: KnowledgeSource; job_id: string; coalesced: boolean }>(
      `/api/knowledge/${baseId}/sources`,
      {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify(payload),
      }
    ),
  patchSource: (
    baseId: string,
    source: KnowledgeSource,
    payload: {
      roots?: Array<{ remote_id: string; kind: string; recursive: boolean; drive_id?: string | null }>;
      excluded_file_ids?: string[];
      paused?: boolean;
    }
  ) =>
    request<{ source: KnowledgeSource; job_id: string | null }>(
      `/api/knowledge/${baseId}/sources/${source.id}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          expected_config_generation: source.config_generation,
          ...payload,
        }),
      }
    ),
  syncSource: (baseId: string, source: KnowledgeSource, mode: "full" | "incremental") =>
    request<{ job_id: string; coalesced: boolean }>(
      `/api/knowledge/${baseId}/sources/${source.id}/sync`,
      {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey() },
        body: JSON.stringify({
          mode,
          expected_config_generation: source.config_generation,
        }),
      }
    ),
  jobs: (baseId: string, sourceId: string) =>
    request<{ items: SyncJob[] }>(`/api/knowledge/${baseId}/sources/${sourceId}/jobs`),
  cancelJob: (baseId: string, sourceId: string, jobId: string) =>
    request<{ job_id: string; status: string }>(
      `/api/knowledge/${baseId}/sources/${sourceId}/jobs/${jobId}/cancel`,
      { method: "POST", body: "{}" }
    ),
  deleteSource: (baseId: string, source: KnowledgeSource) =>
    request<{ status: string; affected_document_count: number }>(
      `/api/knowledge/${baseId}/sources/${source.id}`,
      { method: "DELETE", headers: { "If-Match": String(source.config_generation) } }
    ),
  revisions: (baseId: string) =>
    request<{ items: KnowledgeRevision[] }>(`/api/knowledge/${baseId}/revisions`),
};
