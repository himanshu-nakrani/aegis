"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, Database, Pause, Play, Plug, RefreshCw, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InlineQueryError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingState } from "@/components/ui/loading-state";
import { SectionCard } from "@/components/ui/section-card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  knowledgeSourceApi,
  type KnowledgeConnection,
  type KnowledgeSource,
  type Provider,
  type SyncJob,
} from "@/lib/knowledge-source-api";

const PROVIDER_NAMES: Record<Provider, string> = {
  google_drive: "Google Drive",
  notion: "Notion",
  s3: "Amazon S3",
};

function sourceKeys(baseId: string) {
  return ["knowledge-connector-sources", baseId] as const;
}

function connectionKeys() {
  return ["knowledge-connector-connections"] as const;
}

function timeLabel(value: string | null): string {
  if (!value) return "Never";
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? "Unknown" : parsed.toLocaleString();
}

function rootKind(provider: Provider): "auto" | "page" | "prefix" {
  return provider === "google_drive" ? "auto" : provider === "notion" ? "page" : "prefix";
}

export interface KnowledgeSourcesProps {
  knowledgeBaseId: string;
}

/** Sources section for the existing Knowledge page. Parent owns page mounting
 * and cache-key centralization; this component uses private, feature-scoped
 * keys until that integration. */
export function KnowledgeSources({ knowledgeBaseId }: KnowledgeSourcesProps) {
  const queryClient = useQueryClient();
  const [connectOpen, setConnectOpen] = useState(false);
  const [configureSource, setConfigureSource] = useState<KnowledgeSource | null>(null);
  const [activitySource, setActivitySource] = useState<KnowledgeSource | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<KnowledgeSource | null>(null);
  const [rootConnection, setRootConnection] = useState<KnowledgeConnection | null>(null);
  const [newRootsText, setNewRootsText] = useState("");
  const [provider, setProvider] = useState<"notion" | "s3">("notion");
  const [displayName, setDisplayName] = useState("");
  const [token, setToken] = useState("");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [sessionToken, setSessionToken] = useState("");
  const [bucket, setBucket] = useState("");
  const [region, setRegion] = useState("us-east-1");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rootsText, setRootsText] = useState("");
  const [exclusionsText, setExclusionsText] = useState("");

  const capabilities = useQuery({
    queryKey: ["knowledge-connector-capabilities"],
    queryFn: knowledgeSourceApi.capabilities,
    refetchInterval: 60_000,
  });
  const connections = useQuery({
    queryKey: connectionKeys(),
    queryFn: knowledgeSourceApi.connections,
    refetchInterval: 30_000,
  });
  const sources = useQuery({
    queryKey: sourceKeys(knowledgeBaseId),
    queryFn: () => knowledgeSourceApi.sources(knowledgeBaseId),
    refetchInterval: 30_000,
  });
  const revisions = useQuery({
    queryKey: ["knowledge-immutable-revisions", knowledgeBaseId],
    queryFn: () => knowledgeSourceApi.revisions(knowledgeBaseId),
    refetchInterval: 30_000,
  });
  const jobs = useQuery({
    queryKey: ["knowledge-source-jobs", knowledgeBaseId, activitySource?.id],
    queryFn: () => knowledgeSourceApi.jobs(knowledgeBaseId, activitySource!.id),
    enabled: !!activitySource,
    refetchInterval: activitySource?.active_job_id ? 2_000 : 30_000,
  });

  useEffect(() => {
    const attempt = new URLSearchParams(window.location.search).get("connect_attempt");
    if (!attempt) return;
    setPending(true);
    setActionError(null);
    knowledgeSourceApi
      .completeGoogleOAuth(attempt)
      .then(() => {
        toast.success("Google Drive connected");
        void queryClient.invalidateQueries({ queryKey: connectionKeys() });
        const url = new URL(window.location.href);
        url.searchParams.delete("connect_attempt");
        window.history.replaceState({}, "", url.toString());
      })
      .catch((error: Error) => setActionError(error.message))
      .finally(() => setPending(false));
  }, [queryClient]);

  useEffect(() => {
    if (!configureSource) return;
    setRootsText(
      configureSource.roots
        .map((root) => root.remote_file_id)
        .join("\n")
    );
    setExclusionsText("");
  }, [configureSource]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: sourceKeys(knowledgeBaseId) });
    void queryClient.invalidateQueries({ queryKey: connectionKeys() });
    void queryClient.invalidateQueries({ queryKey: ["knowledge-immutable-revisions", knowledgeBaseId] });
    void queryClient.invalidateQueries({ queryKey: ["knowledge-source-jobs"] });
  };

  const run = async (action: () => Promise<unknown>, success?: string) => {
    setPending(true);
    setActionError(null);
    try {
      await action();
      if (success) toast.success(success);
      invalidate();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "The connector request failed");
    } finally {
      setPending(false);
    }
  };

  const connectGoogle = () =>
    run(async () => {
      const result = await knowledgeSourceApi.startGoogleOAuth(knowledgeBaseId);
      window.location.assign(result.authorization_url);
    });

  const createConnection = () => {
    const payload = {
      provider,
      display_name: displayName.trim() || undefined,
      ...(provider === "notion"
        ? { token }
        : {
            access_key_id: accessKeyId,
            secret_access_key: secretAccessKey,
            session_token: sessionToken || undefined,
            bucket,
            region,
          }),
    };
    void run(async () => {
      await knowledgeSourceApi.createSecretConnection(payload);
      setConnectOpen(false);
      setToken("");
      setSecretAccessKey("");
      setSessionToken("");
    }, `${PROVIDER_NAMES[provider]} connected`);
  };

  const addRoots = () => {
    if (!rootConnection || !newRootsText.trim()) return;
    const roots = newRootsText
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((remote_id) => ({ remote_id, kind: rootKind(rootConnection.provider), recursive: true }));
    void run(async () => {
      await knowledgeSourceApi.createSource(knowledgeBaseId, {
        connection_id: rootConnection.id,
        roots,
        excluded_file_ids: [],
      });
      setRootConnection(null);
      setNewRootsText("");
    }, "Source saved; initial sync queued");
  };

  const saveRoots = () => {
    if (!configureSource) return;
    const roots = rootsText
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((remote_id) => ({
        remote_id,
        kind: rootKind(configureSource.provider),
        recursive: true,
        drive_id: null,
      }));
    const exclusions = exclusionsText
      .split(/[\n,]/)
      .map((value) => value.trim())
      .filter(Boolean);
    void run(async () => {
      await knowledgeSourceApi.patchSource(knowledgeBaseId, configureSource, {
        roots,
        excluded_file_ids: exclusions,
      });
      setConfigureSource(null);
    }, "Selection saved; reconciliation queued");
  };

  const sourceRows = sources.data?.items ?? [];
  const connectionRows = (connections.data ?? []).filter((item) => item.status !== "disconnected");
  const revisionRows = revisions.data?.items ?? [];

  return (
    <div className="space-y-4">
      <SectionCard
        id="knowledge-sources"
        title="Sources"
        description="Read-only provider connections. Content appears only after a complete, authorized revision is activated."
        actions={
          <Button
            size="sm"
            variant="outline"
            onClick={() => setConnectOpen(true)}
            disabled={pending}
          >
            <Plug className="mr-2 h-3.5 w-3.5" /> Connect source
          </Button>
        }
      >
        <div className="space-y-4">
          {actionError && (
            <InlineQueryError
              message="Connector action failed"
              detail={actionError}
              onRetry={() => setActionError(null)}
            />
          )}
          {(connections.isError || sources.isError) && (
            <InlineQueryError
              message="Couldn't load sources"
              detail={(connections.error || sources.error)?.message}
              onRetry={() => {
                void connections.refetch();
                void sources.refetch();
              }}
            />
          )}
          {(connections.isLoading || sources.isLoading) && <LoadingState label="Loading sources" />}
          {!connections.isLoading && !connectionRows.length && !sourceRows.length && (
            <div className="rounded-md border border-dashed border-border-mid px-4 py-6 text-center">
              <Cloud className="mx-auto mb-2 h-5 w-5 text-muted" />
              <p className="text-sm text-foreground">No synced sources yet</p>
              <p className="mt-1 text-xs text-muted">Connecting an account never starts ingestion. Select roots explicitly.</p>
            </div>
          )}

          {connectionRows.map((connection) => (
            <div key={connection.id} className="rounded-md border border-border bg-surface-raised p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                    {PROVIDER_NAMES[connection.provider]}
                    <span className={connection.status === "connected" ? "text-emerald-400" : "text-amber-400"}>
                      {connection.status.replaceAll("_", " ")}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted">
                    {connection.email_display || "Connected account"} · {connection.attached_source_count} source(s)
                  </p>
                  {connection.last_auth_error_code && (
                    <p className="mt-1 text-xs text-destructive">Reconnect required: {connection.last_auth_error_code}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => { setRootConnection(connection); setNewRootsText(""); }}>
                    <Database className="mr-2 h-3.5 w-3.5" /> Add roots
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() =>
                      void run(
                        () => knowledgeSourceApi.disconnectConnection(connection),
                        "Disconnected and local access denied"
                      )
                    }
                  >
                    Disconnect
                  </Button>
                </div>
              </div>
            </div>
          ))}

          {!!sourceRows.length && (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full min-w-[760px] text-left text-xs">
                <thead className="bg-surface-input text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">Source</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Freshness / access</th>
                    <th className="px-3 py-2 font-medium">Last checked</th>
                    <th className="px-3 py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {sourceRows.map((source) => (
                    <tr key={source.id}>
                      <td className="px-3 py-3">
                        <div className="font-medium text-foreground">{PROVIDER_NAMES[source.provider]}</div>
                        <div className="mt-0.5 text-muted">{source.connection_label || "Connected account"}</div>
                        <div className="mt-1 text-muted">{source.roots.length} root(s) · {source.counts.indexed ?? 0} indexed</div>
                      </td>
                      <td className="px-3 py-3">
                        <span className={source.status === "ready" ? "text-emerald-400" : source.status === "blocked" ? "text-destructive" : "text-amber-400"}>
                          {source.status}
                        </span>
                        {source.last_error_code && <div className="mt-1 text-destructive">{source.last_error_code}</div>}
                      </td>
                      <td className="px-3 py-3">
                        <span className={source.access_status === "allowed" ? "text-emerald-400" : "text-destructive"}>
                          {source.access_status}
                        </span>
                        <div className="mt-1 text-muted">{source.freshness_status}</div>
                      </td>
                      <td className="px-3 py-3 text-muted">
                        {timeLabel(source.last_content_checked_at)}
                        <div className="mt-1">Next: {timeLabel(source.next_sync_at)}</div>
                      </td>
                      <td className="px-3 py-3">
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="ghost" disabled={pending || source.status === "disconnected"} onClick={() => setConfigureSource(source)}>
                            Roots
                          </Button>
                          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setActivitySource(source)}>
                            Activity
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label="Sync now"
                            disabled={pending || source.access_status !== "allowed" || source.status === "disconnected"}
                            onClick={() => void run(() => knowledgeSourceApi.syncSource(knowledgeBaseId, source, source.last_reconciled_at ? "incremental" : "full"), "Sync queued")}
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={source.paused ? "Resume updates" : "Pause updates"}
                            disabled={pending || source.status === "disconnected"}
                            onClick={() => void run(() => knowledgeSourceApi.patchSource(knowledgeBaseId, source, { paused: !source.paused }), source.paused ? "Updates resumed" : "Automatic updates paused")}
                          >
                            {source.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                          </Button>
                          <Button size="icon" variant="ghost" aria-label="Disconnect source" disabled={pending} onClick={() => setDisconnectTarget(source)}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div>
            <h3 className="text-xs font-semibold text-foreground">Revisions</h3>
            {!revisionRows.length ? (
              <p className="mt-2 text-xs text-muted">No synced revision yet. Staging content is not searchable.</p>
            ) : (
              <div className="mt-2 space-y-1">
                {revisionRows.slice(0, 5).map((revision) => (
                  <div key={revision.id} className="flex items-center justify-between rounded border border-border px-3 py-2 text-xs">
                    <span className="text-foreground">Revision {revision.sequence}{revision.active ? " · active" : " · historical"}</span>
                    <span className={revision.access_status === "allowed" ? "text-muted" : "text-destructive"}>
                      {revision.member_count} documents · {revision.chunk_count} chunks · {revision.access_status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </SectionCard>

      <Dialog open={connectOpen} onOpenChange={setConnectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect a read-only source</DialogTitle>
            <DialogDescription>
              Secrets are submitted directly to the server, validated remotely, and stored encrypted. They are never returned to this browser.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="rounded-md border border-border bg-surface-input p-3">
              <Button
                className="w-full"
                variant="outline"
                disabled={pending || !capabilities.data?.google_drive.available}
                onClick={() => void connectGoogle()}
                title={capabilities.data?.google_drive.unavailable_reason || undefined}
              >
                Connect Google Drive
              </Button>
              <p className="mt-2 text-xs leading-5 text-muted">
                Grants openid, email and broad Drive read-only access, but Aegis imports only selected roots. Text-only imports exclude comments, embedded media and unsupported types. Selected content may be processed by configured workflow models.
              </p>
              {!capabilities.data?.google_drive.available && (
                <p className="mt-2 text-xs text-amber-400">{capabilities.data?.google_drive.unavailable_reason || "Checking administrator setup"}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="source-provider">Other provider</Label>
              <Select value={provider} onValueChange={(value) => setProvider(value as "notion" | "s3")}>
                <SelectTrigger id="source-provider"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="notion">Notion integration</SelectItem>
                  <SelectItem value="s3">Amazon S3</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="source-display-name">Display name (optional)</Label>
              <Input id="source-display-name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
            </div>
            {provider === "notion" ? (
              <div className="space-y-2">
                <Label htmlFor="notion-token">Integration token</Label>
                <Input id="notion-token" type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} />
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-2"><Label htmlFor="s3-key">Access key ID</Label><Input id="s3-key" value={accessKeyId} onChange={(event) => setAccessKeyId(event.target.value)} /></div>
                  <div className="space-y-2"><Label htmlFor="s3-secret">Secret access key</Label><Input id="s3-secret" type="password" autoComplete="off" value={secretAccessKey} onChange={(event) => setSecretAccessKey(event.target.value)} /></div>
                  <div className="space-y-2"><Label htmlFor="s3-bucket">Bucket</Label><Input id="s3-bucket" value={bucket} onChange={(event) => setBucket(event.target.value)} /></div>
                  <div className="space-y-2"><Label htmlFor="s3-region">Region</Label><Input id="s3-region" value={region} onChange={(event) => setRegion(event.target.value)} /></div>
                </div>
                <div className="space-y-2"><Label htmlFor="s3-session">Session token (optional)</Label><Input id="s3-session" type="password" autoComplete="off" value={sessionToken} onChange={(event) => setSessionToken(event.target.value)} /></div>
              </>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConnectOpen(false)}>Cancel</Button>
            <Button disabled={pending || !capabilities.data?.[provider]?.available} onClick={createConnection}>Validate and connect</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!rootConnection} onOpenChange={(open) => !open && setRootConnection(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Select {rootConnection ? PROVIDER_NAMES[rootConnection.provider] : "provider"} roots</DialogTitle>
            <DialogDescription>Enter one provider ID or recognized provider URL per line. Nothing imports until you save and queue the initial full sync.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="new-source-roots">{rootConnection?.provider === "s3" ? "Bucket-relative prefixes" : rootConnection?.provider === "notion" ? "Notion page IDs or URLs" : "Drive file IDs, folder IDs, or URLs"}</Label>
            <textarea id="new-source-roots" className="min-h-32 w-full rounded-md border border-border bg-surface-input p-3 text-sm text-foreground" value={newRootsText} onChange={(event) => setNewRootsText(event.target.value)} />
            <p className="text-xs text-muted">Drive file roots use this same form: each ID is validated and resolved server-side as a file or folder.</p>
          </div>
          <DialogFooter><Button variant="ghost" onClick={() => setRootConnection(null)}>Cancel</Button><Button disabled={pending || !newRootsText.trim()} onClick={addRoots}>Save roots and sync</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!configureSource} onOpenChange={(open) => !open && setConfigureSource(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Source roots</DialogTitle><DialogDescription>One provider ID or recognized provider URL per line. Folders and prefixes are recursive. Removing a root immediately denies its no-longer-selected content.</DialogDescription></DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2"><Label htmlFor="source-roots">Selected roots</Label><textarea id="source-roots" className="min-h-28 w-full rounded-md border border-border bg-surface-input p-3 text-sm text-foreground" value={rootsText} onChange={(event) => setRootsText(event.target.value)} /></div>
            <div className="space-y-2"><Label htmlFor="source-exclusions">Excluded remote IDs (explicit, persisted)</Label><textarea id="source-exclusions" className="min-h-20 w-full rounded-md border border-border bg-surface-input p-3 text-sm text-foreground" value={exclusionsText} onChange={(event) => setExclusionsText(event.target.value)} /></div>
          </div>
          <DialogFooter><Button variant="ghost" onClick={() => setConfigureSource(null)}>Cancel</Button><Button disabled={pending || !rootsText.trim()} onClick={saveRoots}>Save and reconcile</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!activitySource} onOpenChange={(open) => !open && setActivitySource(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>Sync activity</DialogTitle><DialogDescription>Durable local job status. Provider operations may be retried; activation happens only after complete ingestion.</DialogDescription></DialogHeader>
          <div className="max-h-96 space-y-2 overflow-y-auto">
            {jobs.isLoading && <LoadingState label="Loading sync activity" />}
            {jobs.data?.items.map((job: SyncJob) => (
              <div key={job.job_id} className="rounded border border-border p-3 text-xs">
                <div className="flex items-center justify-between gap-2"><span className="font-medium text-foreground">{job.mode} · {job.phase}</span><span className={job.status === "failed" ? "text-destructive" : "text-muted"}>{job.status}</span></div>
                <div className="mt-2 text-muted">{timeLabel(job.started_at)} · indexed {job.counts.indexed ?? 0}</div>
                {job.error_code && <div className="mt-1 text-destructive">{job.error_code}</div>}
                {job.revision_id && <div className="mt-1 text-emerald-400">Activated sealed revision</div>}
                {["queued", "running"].includes(job.status) && activitySource && (
                  <Button className="mt-3" size="sm" variant="outline" disabled={pending || !!job.cancel_requested_at} onClick={() => void run(() => knowledgeSourceApi.cancelJob(knowledgeBaseId, activitySource.id, job.job_id), "Cancellation requested")}><X className="mr-2 h-3.5 w-3.5" /> Cancel job</Button>
                )}
              </div>
            ))}
            {!jobs.isLoading && !jobs.data?.items.length && <p className="text-xs text-muted">No sync jobs yet.</p>}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!disconnectTarget} onOpenChange={(open) => !open && setDisconnectTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Stop access and remove synced knowledge?</DialogTitle><DialogDescription>This immediately denies the source in active and historical revisions. Previously delivered outputs and external provider copies cannot be recalled.</DialogDescription></DialogHeader>
          {disconnectTarget && <p className="text-xs text-muted">{PROVIDER_NAMES[disconnectTarget.provider]} · {disconnectTarget.roots.length} selected root(s)</p>}
          <DialogFooter><Button variant="ghost" onClick={() => setDisconnectTarget(null)}>Keep source</Button><Button variant="destructive" disabled={pending} onClick={() => { const source = disconnectTarget; if (!source) return; void run(async () => { await knowledgeSourceApi.deleteSource(knowledgeBaseId, source); setDisconnectTarget(null); }, "Source access denied"); }}>Stop access</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
