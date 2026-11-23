import { ApiRequestError } from "@/lib/api";
import { authHeaders } from "@/lib/auth";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export type PluginConfigurationValue = string | number | boolean | null;

export interface PluginConfigurationField {
  key: string;
  label: string;
  description?: string | null;
  type: "string" | "number" | "boolean" | "url";
  required: boolean;
  default?: PluginConfigurationValue;
  placeholder?: string | null;
}

export interface PluginAction {
  kind: "http" | "graphql";
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  query?: string;
  variables?: string;
  operation_name?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface PluginNodeDefinition {
  key: string;
  display_name: string;
  description: string;
  category: "tools" | "data" | "llm" | "flow" | "quality";
  icon: "globe" | "database" | "braces" | "box" | "sparkles";
  adapter_type: string;
  config_template: Record<string, unknown>;
  action?: PluginAction | null;
}

export interface PluginManifest {
  schema_version: 1;
  slug: string;
  name: string;
  version: string;
  description: string;
  publisher: { name: string; url?: string | null; verified: false };
  category: string;
  license: string;
  homepage?: string | null;
  categories: string[];
  configuration: PluginConfigurationField[];
  nodes: PluginNodeDefinition[];
  example_graph?: { nodes: unknown[]; edges: unknown[] } | null;
}

export interface PluginNodeView {
  type: string;
  key: string;
  label: string;
  description: string;
  category: string;
  icon: string;
  adapter_type: string;
  default_data: Record<string, unknown>;
  executable: boolean;
  supports_expressions: boolean;
  warning: string;
}

export interface PluginSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  publisher: { name: string; url?: string | null; verified: false };
  category: string;
  categories: string[];
  license: string;
  homepage?: string | null;
  node_count: number;
  install_count: number;
  status: string;
  manifest_hash: string | null;
  published_at: string | null;
  owned_by_current_user: boolean;
  installed_release_id: string | null;
  installed_version: string | null;
  latest_release_id: string | null;
  warning: string;
}

export interface PluginRelease {
  id: string;
  plugin_id: string;
  version: string;
  manifest_hash: string;
  publication_generation: number;
  created_at: string | null;
  manifest: PluginManifest;
}

export interface PluginDetail extends PluginSummary {
  manifest: PluginManifest;
  releases: PluginRelease[];
}

export interface PluginDraft {
  id: string;
  manifest: PluginManifest;
  status: string;
  published_version: string | null;
  publication_generation: number;
  created_at: string | null;
  updated_at: string | null;
}

export interface PluginInstallation {
  id: string;
  plugin_id: string;
  release_id: string;
  slug: string;
  name: string;
  version: string;
  enabled: boolean;
  configuration: Record<string, PluginConfigurationValue>;
  provenance: {
    publisher: { name: string; url?: string | null; verified: false };
    publisher_id: string;
    release_id: string;
    manifest_hash: string;
    publication_generation: number;
    license: string;
    verified: false;
  };
  latest_release_id: string | null;
  update_available: boolean;
  nodes: PluginNodeView[];
  installed_at: string | null;
  updated_at: string | null;
  warning: string;
}
export interface PluginClient {
  list(search?: string, category?: string): Promise<PluginSummary[]>;
  categories(): Promise<{ categories: string[] }>;
  get(id: string): Promise<PluginDetail>;
  getRelease(id: string): Promise<PluginRelease>;
  listInstalled(): Promise<PluginInstallation[]>;
  listDrafts(): Promise<PluginDraft[]>;
  createDraft(manifest: unknown): Promise<PluginDraft>;
  updateDraft(id: string, manifest: unknown): Promise<PluginDraft>;
  deleteDraft(id: string): Promise<void>;
  publishDraft(id: string): Promise<PluginDetail>;
  install(id: string, releaseId?: string, configuration?: Record<string, PluginConfigurationValue>): Promise<PluginInstallation>;
  updateInstallation(id: string, update: { enabled?: boolean; configuration?: Record<string, PluginConfigurationValue> }): Promise<PluginInstallation>;
  upgrade(id: string, releaseId?: string): Promise<PluginInstallation>;
  uninstall(id: string): Promise<void>;
}
async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
      ...(options?.headers || {}),
    },
  });
  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try {
      const parsed = JSON.parse(text) as { detail?: unknown };
      if (typeof parsed.detail === "string") message = parsed.detail;
      else if (Array.isArray(parsed.detail)) {
        message = parsed.detail
          .map((entry: { loc?: unknown[]; msg?: string }) =>
            `${Array.isArray(entry.loc) ? entry.loc.join(".") : ""}: ${entry.msg || "Invalid value"}`
          )
          .join("; ");
      }
    } catch {
      if (text.trim().startsWith("<")) message = "";
    }
    throw new ApiRequestError(response.status, message || `Request failed: ${response.status}`);
  }
  const text = await response.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiRequestError(response.status, `Request failed: ${response.status} (non-JSON response)`);
  }
}

export function createPluginClient(): PluginClient {
  return {
    list: (search?: string, category?: string) => {
      const params = new URLSearchParams();
      if (search?.trim()) params.set("search", search.trim());
      if (category && category !== "all") params.set("category", category);
      const suffix = params.size ? `?${params.toString()}` : "";
      return request<PluginSummary[]>(`/api/plugins${suffix}`);
    },
    categories: () => request<{ categories: string[] }>("/api/plugins/categories"),
    get: (id: string) => request<PluginDetail>(`/api/plugins/${id}`),
    getRelease: (id: string) => request<PluginRelease>(`/api/plugins/releases/${id}`),
    listInstalled: () => request<PluginInstallation[]>("/api/plugins/installed"),
    listDrafts: () => request<PluginDraft[]>("/api/plugins/drafts"),
    createDraft: (manifest: unknown) =>
      request<PluginDraft>("/api/plugins/drafts", {
        method: "POST",
        body: JSON.stringify({ manifest }),
      }),
    updateDraft: (id: string, manifest: unknown) =>
      request<PluginDraft>(`/api/plugins/drafts/${id}`, {
        method: "PUT",
        body: JSON.stringify({ manifest }),
      }),
    deleteDraft: (id: string) =>
      request<void>(`/api/plugins/drafts/${id}`, { method: "DELETE" }),
    publishDraft: (id: string) =>
      request<PluginDetail>(`/api/plugins/drafts/${id}/publish`, { method: "POST" }),
    install: (id: string, releaseId?: string, configuration?: Record<string, PluginConfigurationValue>) =>
      request<PluginInstallation>(`/api/plugins/${id}/install`, {
        method: "POST",
        body: JSON.stringify({ release_id: releaseId || null, configuration: configuration || {} }),
      }),
    updateInstallation: (
      id: string,
      update: { enabled?: boolean; configuration?: Record<string, PluginConfigurationValue> }
    ) =>
      request<PluginInstallation>(`/api/plugins/installations/${id}`, {
        method: "PATCH",
        body: JSON.stringify(update),
      }),
    upgrade: (id: string, releaseId?: string) =>
      request<PluginInstallation>(`/api/plugins/installations/${id}/upgrade`, {
        method: "POST",
        body: JSON.stringify({ release_id: releaseId || null }),
      }),
    uninstall: (id: string) =>
      request<void>(`/api/plugins/installations/${id}`, { method: "DELETE" }),
  };
}

export const pluginApi = createPluginClient();

/** Local keys keep the shared query-key registry untouched during integration. */
export const pluginQueryKeys = {
  marketplace: (search: string, category: string) => ["plugins", "marketplace", search, category] as const,
  installed: ["plugins", "installed"] as const,
  drafts: ["plugins", "drafts"] as const,
  detail: (id: string) => ["plugins", "detail", id] as const,
};

export async function invalidatePluginQueries(queryClient: {
  invalidateQueries: (options: { queryKey: readonly unknown[] }) => Promise<void>;
}) {
  await queryClient.invalidateQueries({ queryKey: ["plugins"] });
}
