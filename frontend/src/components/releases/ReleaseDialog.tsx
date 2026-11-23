"use client";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2, ShieldCheck, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { releaseApi, releaseKeys, type ReleaseCheck } from "@/lib/release-api";

export function ReleaseDialog({ workflowId, versionId, open, onOpenChange, onPublished }: { workflowId: string; versionId: string; open: boolean; onOpenChange: (open: boolean) => void; onPublished?: () => void }) {
  const client = useQueryClient();
  const [checkId, setCheckId] = useState<string | null>(null);
  const [datasetId, setDatasetId] = useState("");
  const [consented, setConsented] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const policy = useQuery({ queryKey: releaseKeys.policy(workflowId), queryFn: () => releaseApi.policy(workflowId), enabled: open });
  const datasets = useQuery({ queryKey: ["datasets", workflowId], queryFn: () => api.listDatasets(workflowId), enabled: open });
  const published = useQuery({ queryKey: queryKeys.published(workflowId), queryFn: () => api.getPublished(workflowId), enabled: open });
  const checks = useQuery({ queryKey: ["release-checks", workflowId], queryFn: () => releaseApi.checks(workflowId), enabled: open });
  const check = useQuery({ queryKey: releaseKeys.check(workflowId, checkId ?? ""), queryFn: () => releaseApi.check(workflowId, checkId!), enabled: open && !!checkId, refetchInterval: (query) => ["queued", "running"].includes(query.state.data?.status ?? "") ? 1500 : false });
  const items = useQuery({ queryKey: releaseKeys.items(workflowId, checkId ?? ""), queryFn: () => releaseApi.items(workflowId, checkId!), enabled: open && !!checkId && !["queued", "running"].includes(check.data?.status ?? "") });
  const pending = ["queued", "running"].includes(check.data?.status ?? "");
  const onError = (exception: Error) => setError(exception.message);

  useEffect(() => {
    if (!checkId && !pending) {
      const eligible = checks.data?.items.find((item) => item.candidate_version_id === versionId && item.publishable && item.status === "passed");
      setCheckId(eligible?.id ?? null);
    }
  }, [checkId, pending, checks.data, versionId]);

  useEffect(() => {
    if (!datasetId && (policy.data?.policy?.dataset_id || datasets.data?.[0]?.id)) setDatasetId(policy.data?.policy?.dataset_id || datasets.data![0].id);
  }, [datasetId, policy.data, datasets.data]);

  const configure = useMutation({
    mutationFn: async () => {
      const current = policy.data ?? await releaseApi.policy(workflowId);
      const evaluator = current.policy?.evaluator_config ?? {
        evaluators: [{ key: "correctness", eval_type: "llm", required: true, criteria: "Judge factual correctness, completeness, and fidelity to the expected reference answer. Penalize unsupported claims and omissions." }],
        aggregation_weights: { correctness: 1 },
      };
      const selected = datasets.data?.find((row) => row.id === datasetId);
      if (!selected || selected.item_count < 1) throw new Error("Create a dataset with at least one expected-output case before publishing.");
      const thresholds = { ...(current.policy?.thresholds ?? {}), min_cases: selected.item_count, min_comparable_cases: current.policy?.thresholds?.min_comparable_cases ?? 1 };
      return releaseApi.configure(workflowId, { expected_revision: current.revision, dataset_id: datasetId, evaluator_config: evaluator, thresholds, execution_safety: { mode: "read_only" }, budget: current.policy?.budget ?? { max_total_tokens: 200000, max_total_cost_usd: 5, timeout_seconds: 900 }, max_age_seconds: current.policy?.max_age_seconds ?? 86400 });
    },
    onSuccess: (data) => { client.setQueryData(releaseKeys.policy(workflowId), data); toast.success("Release policy saved"); },
    onError,
  });

  const start = useMutation({
    mutationFn: async () => {
      if (!policy.data?.configured) await configure.mutateAsync();
      const current = await releaseApi.policy(workflowId);
      if (!current.policy) throw new Error("Configure the release policy first.");
      return releaseApi.startCheck(workflowId, versionId, published.data?.publication_generation ?? 0, current.revision, crypto.randomUUID());
    },
    onSuccess: (data) => { setCheckId(data.id); setError(null); },
    onError,
  });

  const cancel = useMutation({ mutationFn: () => releaseApi.cancel(workflowId, checkId!), onSuccess: (data) => client.setQueryData(releaseKeys.check(workflowId, data.id), data) });
  const publish = useMutation({
    mutationFn: async () => {
      const current = check.data;
      if (!current || !current.publishable) throw new Error("The release check is not eligible for publication.");
      return api.publishVersion(workflowId, { version_id: current.candidate_version_id, release_check_id: current.id, execution_manifest_id: current.candidate_manifest_id, evaluation_snapshot_id: current.evaluation_snapshot_id, expected_publication_generation: current.publication_generation, expected_policy_revision: current.policy_revision });
    },
    onSuccess: (data) => { toast.success(`Published v${data.published_version_number}`); void client.invalidateQueries({ queryKey: queryKeys.published(workflowId) }); void client.invalidateQueries({ queryKey: queryKeys.deployDescriptor(workflowId) }); onPublished?.(); onOpenChange(false); },
    onError,
  });

  const reasons = useMemo(() => [...(check.data?.summary?.violations ?? []), ...(check.data?.reasons ?? [])], [check.data]);
  const ready = check.data?.status === "passed" && check.data.publishable;
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto border-border bg-surface">
    <DialogHeader><DialogTitle className="flex items-center gap-2"><ShieldCheck className="h-5 w-5" />Release review</DialogTitle><DialogDescription>Execute a frozen evaluation dataset against the immutable saved version. Side-effecting and external-tool nodes must be made read-only before release.</DialogDescription></DialogHeader>
    <div className="space-y-5 py-2">
      <div className="rounded-lg border border-border-mid bg-surface-raised p-4 text-sm text-muted"><p>Candidate: <span className="font-mono text-xs text-foreground">{versionId}</span></p><p className="mt-1">Current generation: {published.data?.publication_generation ?? 0} · {published.data?.attestation_status ?? "loading"}</p></div>
      {!policy.data?.configured ? <div className="space-y-3"><Label htmlFor="release-dataset">Release evaluation dataset</Label><Select value={datasetId} onValueChange={setDatasetId}><SelectTrigger id="release-dataset"><SelectValue placeholder="Select a golden dataset" /></SelectTrigger><SelectContent>{datasets.data?.map((dataset) => <SelectItem key={dataset.id} value={dataset.id}>{dataset.name} · {dataset.item_count} cases</SelectItem>)}</SelectContent></Select><p className="text-xs text-muted">Uses an LLM judge for reference-grounded correctness by default. Dataset expectations must be present for every case.</p><Button variant="outline" onClick={() => configure.mutate()} disabled={configure.isPending || !datasetId}>{configure.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}Save release policy</Button></div> : <div className="rounded-lg border border-border-mid p-4 text-sm"><p className="font-medium text-foreground">Policy revision {policy.data.revision}</p><p className="mt-1 text-muted">{policy.data.policy?.thresholds.min_cases} frozen cases · configured evaluator gates · {policy.data.policy?.max_age_seconds}s evidence validity</p><p className="mt-1 break-all font-mono text-xs text-subtle">{policy.data.config_hash}</p></div>}
      <label className="flex gap-3 text-sm text-muted"><input type="checkbox" checked={consented} onChange={(event) => setConsented(event.target.checked)} className="mt-1 accent-accent" /><span>Execute workflow inputs and configured evaluators in read-only mode. External model calls may incur cost. Evidence is retained for release review.</span></label>
      {!checkId ? <Button onClick={() => start.mutate()} disabled={start.isPending || !consented}>{start.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}Run release check</Button> : <CheckStatus check={check.data} pending={pending} onCancel={() => cancel.mutate()} cancelling={cancel.isPending} />}
      {reasons.length > 0 ? <div className="rounded-lg border border-error/40 p-3"><p className="text-sm font-medium text-error">Publication blocked</p><ul className="mt-2 space-y-1 text-xs text-muted">{reasons.map((reason, index) => <li key={`${reason.code}-${index}`}><span className="font-mono text-foreground">{reason.code}</span>{reason.detail ? ` — ${reason.detail}` : ""}</li>)}</ul></div> : null}
      {items.data?.items.length ? <div className="max-h-48 overflow-auto rounded-lg border border-border-mid"><table className="w-full text-left text-xs"><thead className="bg-surface-raised text-muted"><tr><th className="p-2">Arm</th><th className="p-2">Outcome</th><th className="p-2">Score</th><th className="p-2">Reason</th></tr></thead><tbody>{items.data.items.map((item) => <tr key={`${item.snapshot_item_id}-${item.arm}`} className="border-t border-border-mid"><td className="p-2">{item.arm}</td><td className="p-2">{item.outcome}</td><td className="p-2">{item.aggregate_score ?? "—"}</td><td className="p-2 text-muted">{item.incomplete_reason || item.error_code || "—"}</td></tr>)}</tbody></table></div> : null}
      {error ? <p role="alert" className="text-sm text-error">{error}</p> : null}
    </div><DialogFooterActions pending={publish.isPending} ready={ready} publish={() => publish.mutate()} close={() => onOpenChange(false)} />
  </DialogContent></Dialog>;
}

function DialogFooterActions({ pending, ready, publish, close }: { pending: boolean; ready: boolean; publish: () => void; close: () => void }) {
  return <div className="flex justify-between border-t border-border pt-4"><Button variant="ghost" onClick={close}>Close</Button><Button onClick={publish} disabled={!ready || pending}>{pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}Publish checked version</Button></div>;
}

function CheckStatus({ check, pending, onCancel, cancelling }: { check?: ReleaseCheck; pending: boolean; onCancel: () => void; cancelling: boolean }) {
  if (!check) return <div className="flex items-center gap-2 text-sm text-muted"><Loader2 className="h-4 w-4 animate-spin" />Loading evidence…</div>;
  return <div className="rounded-lg border border-border-mid p-4"><div className="flex items-center gap-2">{pending ? <Loader2 className="h-4 w-4 animate-spin" /> : check.status === "passed" ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-error" />}<Badge variant={check.status === "passed" ? "success" : "outline"}>{check.status}</Badge><span className="text-sm text-muted">Immutable release evidence</span>{pending ? <Button variant="outline" size="sm" className="ml-auto" onClick={onCancel} disabled={cancelling}>Cancel check</Button> : null}</div><p className="mt-2 break-all font-mono text-xs text-subtle">Check {check.id}</p>{check.summary?.coverage ? <p className="mt-2 text-xs text-muted">{Object.entries(check.summary.coverage).map(([key, value]) => `${key}: ${value}`).join(" · ")}</p> : null}</div>;
}
