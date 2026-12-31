"use client";

import { useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Row } from "@/components/ui/row";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ApiConnectionState } from "@/components/ui/connection-state";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingState } from "@/components/ui/loading-state";
import { RowDeleteButton } from "@/components/ui/row-delete-button";
import { SectionCard } from "@/components/ui/section-card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api } from "@/lib/api";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/format-date";
import { LLM_PROVIDERS } from "@/lib/llm-providers";
import { queryKeys } from "@/lib/query-keys";
import { cn } from "@/lib/utils";
import type { CredentialType } from "@/types/workflow";
import { MCPServersPanel } from "@/components/credentials/MCPServersPanel";

type ProviderOrIntegrationCredentialType = Exclude<CredentialType, "mcp"> | "oauth";

const REQUIRED_CREDENTIAL_FIELDS: Record<ProviderOrIntegrationCredentialType, string[]> = {
  slack: ["webhook_url"],
  discord: ["webhook_url"],
  postgres: ["connection_url"],
  email: ["smtp_host", "smtp_user", "smtp_password"],
  oauth: ["access_token"],
  openai: ["api_key"],
  anthropic: ["api_key"],
  fireworks: ["api_key"],
  openrouter: ["api_key"],
  graphql: ["endpoint", "api_key"],
  notion: ["api_key"],
  featherless: ["api_key"],
  vercel: ["api_key"],
};

const API_KEY_FIELD = { key: "api_key", label: "API key", secret: true };
const BASE_URL_FIELD = { key: "base_url", label: "Base URL (optional)" };

const CONFIG_HINTS: Record<
  ProviderOrIntegrationCredentialType,
  Array<{ key: string; label: string; secret?: boolean }>
> = {
  slack: [{ key: "webhook_url", label: "Webhook URL", secret: true }],
  discord: [{ key: "webhook_url", label: "Webhook URL", secret: true }],
  oauth: [{ key: "access_token", label: "OAuth access token", secret: true }],
  email: [
    { key: "smtp_host", label: "SMTP host" },
    { key: "smtp_port", label: "SMTP port" },
    { key: "smtp_user", label: "SMTP user" },
    { key: "smtp_password", label: "SMTP password", secret: true },
    { key: "from", label: "From address" },
    { key: "to", label: "Default to address" },
  ],
  postgres: [{ key: "connection_url", label: "Connection URL", secret: true }],
  graphql: [{ key: "endpoint", label: "GraphQL endpoint" }, { key: "api_key", label: "API key", secret: true }],
  notion: [{ key: "api_key", label: "Internal integration token", secret: true }],
  openai: [API_KEY_FIELD],
  anthropic: [API_KEY_FIELD],
  fireworks: [API_KEY_FIELD],
  openrouter: [API_KEY_FIELD, BASE_URL_FIELD],
  featherless: [API_KEY_FIELD, BASE_URL_FIELD],
  vercel: [API_KEY_FIELD, BASE_URL_FIELD],
};

/**
 * The whole credentials manager: saved-secret list with delete, plus the
 * typed add form. Owns its query and error state so a credentials outage
 * degrades only this page, never the surfaces that link to it.
 */
export function CredentialsPanel() {
  const queryClient = useQueryClient();
  const [credName, setCredName] = useState("");
  const [credType, setCredType] = useState<ProviderOrIntegrationCredentialType>("slack");
  const [credConfig, setCredConfig] = useState<Record<string, string>>({});
  const [savingCred, setSavingCred] = useState(false);
  const [credentialFormOpen, setCredentialFormOpen] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [deleteTargetName, setDeleteTargetName] = useState<string | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const addCredentialButtonRef = useRef<HTMLButtonElement>(null);
  const deletePendingRef = useRef(false);
  const [credFieldErrors, setCredFieldErrors] = useState<Record<string, string>>({});
  const baseId = useId();
  const fieldId = (name: string) => `${baseId}-${name}`;

  const {
    data: credentials = [],
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.credentials,
    queryFn: api.listCredentials,
  });

  const providerAndIntegrationCredentials = credentials.filter((credential) => credential.type !== "mcp");
  const validateCredField = (fieldKey: string, value = credConfig[fieldKey]) => {
    const required = REQUIRED_CREDENTIAL_FIELDS[credType];
    if (!required.includes(fieldKey)) return true;
    const valid = Boolean(value?.trim());
    setCredFieldErrors((prev) => ({
      ...prev,
      [fieldKey]: valid ? "" : "This field is required",
    }));
    return valid;
  };

  const validateAllCredFields = () => {
    const errors: Record<string, string> = {};
    for (const fieldKey of REQUIRED_CREDENTIAL_FIELDS[credType]) {
      if (!credConfig[fieldKey]?.trim()) {
        errors[fieldKey] = "This field is required";
      }
    }
    setCredFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleCreateCredential = async () => {
    if (!credName.trim()) {
      toast.error("Credential name is required");
      return;
    }
    if (!validateAllCredFields()) {
      toast.error("Fill in all required credential fields");
      return;
    }
    setSavingCred(true);
    try {
      const created = await api.createCredential({
        name: credName.trim(),
        type: credType,
        config: credConfig,
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.credentials });
      setCredName("");
      setCredConfig({});
      setCredFieldErrors({});
      setCredentialFormOpen(false);
      toast.success(`Credential "${created.name}" saved`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save credential");
    } finally {
      setSavingCred(false);
    }
  };

  const handleDeleteCredential = async (id: string) => {
    deletePendingRef.current = true;
    try {
      await api.deleteCredential(id);
      deleteButtonRef.current = null;
      await queryClient.invalidateQueries({ queryKey: queryKeys.credentials });
      toast.success("Credential deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete credential");
      throw err;
    } finally {
      deletePendingRef.current = false;
    }
  };

  if (isError) {
    return (
      <ApiConnectionState
        description="Credentials could not be loaded. Check the API target, then retry."
        error={error}
        onRetry={() => {
          void refetch();
        }}
      />
    );
  }

  return (
    <div className="space-y-6">
      <SectionCard
        title={
          <>
            Saved credentials
            {!isLoading && (
              <span className="font-normal text-muted tabular-nums">
                {` · ${providerAndIntegrationCredentials.length}`}
              </span>
            )}
          </>
        }
        description="Credentials for integration and provider steps."
        flush
        actions={
          <Button
            ref={addCredentialButtonRef}
            type="button"
            size="sm"
            aria-expanded={credentialFormOpen}
            aria-controls={fieldId("create-credential")}
            onClick={() => setCredentialFormOpen((open) => !open)}
            className="gap-1.5"
          >
            {!credentialFormOpen && <Plus className="h-3.5 w-3.5" aria-hidden />}
            {credentialFormOpen ? "Cancel" : "Add credential"}
          </Button>
        }
      >
        {isLoading ? (
          <LoadingState variant="list" />
        ) : providerAndIntegrationCredentials.length === 0 ? (
          <EmptyState
            compact
            icon={KeyRound}
            title="No credentials yet"
            description="Saved provider and integration credentials will appear here."
          />
        ) : (
          <ul className="divide-y divide-border">
            {providerAndIntegrationCredentials.map((cred) => (
              <li key={cred.id} className="group relative">
                <Row className="pr-10">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <p className="truncate text-sm font-medium text-foreground">
                      {cred.name}
                    </p>
                    <Badge variant="outline" className="font-mono text-2xs lowercase">
                      {cred.type}
                    </Badge>
                  </div>
                  {cred.created_at && (
                    <span
                      className="ml-auto shrink-0 font-mono text-2xs text-subtle tabular-nums"
                      title={formatFullTimestamp(cred.created_at)}
                    >
                      added {formatRelativeTime(cred.created_at)}
                    </span>
                  )}
                </Row>
                <RowDeleteButton
                  aria-label={`Delete credential ${cred.name}`}
                  onClick={(event) => {
                    deleteButtonRef.current = event.currentTarget;
                    setDeleteTargetId(cred.id);
                    setDeleteTargetName(cred.name);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2"
                />
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <div id={fieldId("create-credential")} hidden={!credentialFormOpen}>
        <SectionCard
          title="New credential"
          description="Secrets are encrypted at rest when APP_ENCRYPTION_KEY is set on the backend."
        >
          <form
            className="space-y-3"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateCredential();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={fieldId("cred-name")}>Name</Label>
                <Input
                  id={fieldId("cred-name")}
                  value={credName}
                  readOnly={savingCred}
                  onChange={(e) => setCredName(e.target.value)}
                  placeholder="slack_default"
                  autoComplete="off"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={fieldId("cred-type")}>Type</Label>
                <Select
                  value={credType}
                  disabled={savingCred}
                  onValueChange={(value) => {
                    setCredType(value as ProviderOrIntegrationCredentialType);
                    setCredConfig({});
                    setCredFieldErrors({});
                  }}
                >
                  <SelectTrigger id={fieldId("cred-type")} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="slack">Slack</SelectItem>
                    <SelectItem value="discord">Discord</SelectItem>
                    <SelectItem value="email">Email</SelectItem>
                    <SelectItem value="postgres">Postgres</SelectItem>
                    <SelectItem value="oauth">OAuth Bearer</SelectItem>
                    {LLM_PROVIDERS.filter((p) => p.needsCredential).map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {CONFIG_HINTS[credType].map((field) => {
                const fid = fieldId(`cred-field-${field.key}`);
                return (
                  <div key={field.key} className="space-y-1.5">
                    <Label
                      htmlFor={fid}
                      required={REQUIRED_CREDENTIAL_FIELDS[credType].includes(field.key)}
                    >
                      {field.label}
                    </Label>
                    <Input
                      id={fid}
                      type={field.secret ? "password" : "text"}
                      value={credConfig[field.key] || ""}
                      readOnly={savingCred}
                      onChange={(e) =>
                        setCredConfig((prev) => ({ ...prev, [field.key]: e.target.value }))
                      }
                      onBlur={() => validateCredField(field.key)}
                      className={cn(credFieldErrors[field.key] && "border-destructive")}
                    />
                    {credFieldErrors[field.key] && (
                      <p className="text-xs text-destructive">{credFieldErrors[field.key]}</p>
                    )}
                  </div>
                );
              })}
            </div>
            <Button
              type="submit"
              size="sm"
              disabled={savingCred}
              className="w-full gap-1.5 sm:w-auto"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {savingCred ? "Saving…" : "Save credential"}
            </Button>
          </form>
        </SectionCard>
      </div>

      <MCPServersPanel />

      <ConfirmDialog
        open={deleteTargetId !== null}
        onOpenChange={(open) => {
          if (!open && !deletePendingRef.current) setDeleteTargetId(null);
        }}
        onCloseAutoFocus={(event) => {
          const opener = deleteButtonRef.current;
          deleteButtonRef.current = null;
          const target = opener?.isConnected ? opener : addCredentialButtonRef.current;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
        title={deleteTargetName !== null ? `Delete credential “${deleteTargetName}”?` : "Delete credential?"}
        description="This will break any workflow that uses this credential. The change cannot be undone."
        confirmLabel="Delete credential"
        loadingLabel="Deleting credential…"
        variant="destructive"
        preserveConfirmFocus
        onConfirm={async () => {
          if (!deleteTargetId) return;
          await handleDeleteCredential(deleteTargetId);
        }}
      />
    </div>
  );
}
