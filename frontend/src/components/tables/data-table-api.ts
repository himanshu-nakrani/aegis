import { ApiRequestError } from "@/lib/api";
import { authHeaders } from "@/lib/auth";
import type {
  DataTableDetail,
  DataTableListResponse,
  DataTableRow,
  DataTableRowListResponse,
} from "./types";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const PREFIX = "/api/data-tables";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${PREFIX}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
      ...(init?.headers || {}),
    },
  });
  const text = await response.text();
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    throw new ApiRequestError(response.status, "The table service returned a non-JSON response");
  }
  if (!response.ok) {
    const body = payload as { detail?: unknown } | undefined;
    let message = "Request failed";
    if (typeof body?.detail === "string") {
      message = body.detail;
    } else if (Array.isArray(body?.detail)) {
      message = body.detail
        .map((item) => (item && typeof item.msg === "string" ? item.msg : "Invalid value"))
        .join("; ");
    }
    throw new ApiRequestError(response.status, message || `Request failed: ${response.status}`);
  }
  return payload as T;
}

function body(value: unknown): RequestInit["body"] {
  return JSON.stringify(value);
}

export const dataTableApi = {
  list(params: { workflowId?: string; search?: string; limit?: number; offset?: number } = {}) {
    const query = new URLSearchParams();
    if (params.workflowId) query.set("workflow_id", params.workflowId);
    if (params.search) query.set("search", params.search);
    if (params.limit != null) query.set("limit", String(params.limit));
    if (params.offset != null) query.set("offset", String(params.offset));
    return request<DataTableListResponse>(`?${query.toString()}`);
  },

  create(input: { workflow_id: string; name: string; description?: string | null }) {
    return request<DataTableDetail>("", { method: "POST", body: body(input) });
  },

  update(id: string, input: { name?: string; description?: string | null }) {
    return request<DataTableDetail>(`/${id}`, { method: "PATCH", body: body(input) });
  },

  remove(id: string) {
    return request<void>(`/${id}`, { method: "DELETE" });
  },

  listRows(
    id: string,
    params: {
      key?: string;
      search?: string;
      filters?: Record<string, string | number | boolean | null>;
      limit?: number;
      offset?: number;
    } = {}
  ) {
    const query = new URLSearchParams();
    if (params.key) query.set("key", params.key);
    if (params.search) query.set("search", params.search);
    if (params.filters && Object.keys(params.filters).length) {
      query.set("filters", JSON.stringify(params.filters));
    }
    if (params.limit != null) query.set("limit", String(params.limit));
    if (params.offset != null) query.set("offset", String(params.offset));
    return request<DataTableRowListResponse>(`/${id}/rows?${query.toString()}`);
  },

  createRow(id: string, input: { key: string; data: Record<string, unknown> }) {
    return request<DataTableRow>(`/${id}/rows`, { method: "POST", body: body(input) });
  },

  upsertRow(id: string, input: { key: string; data: Record<string, unknown> }) {
    return request<DataTableRow>(`/${id}/rows`, { method: "PUT", body: body(input) });
  },

  lookupRow(id: string, key: string) {
    return request<DataTableRow | { found: false }>(`/${id}/rows/lookup`, {
      method: "POST",
      body: body({ key }),
    });
  },

  updateRow(id: string, rowId: string, data: Record<string, unknown>) {
    return request<DataTableRow>(`/${id}/rows/${rowId}`, { method: "PATCH", body: body({ data }) });
  },

  removeRow(id: string, rowId: string) {
    return request<void>(`/${id}/rows/${rowId}`, { method: "DELETE" });
  },
};
