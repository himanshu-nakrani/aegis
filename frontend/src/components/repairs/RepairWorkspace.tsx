"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, RefreshCw, ShieldOff } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineQueryError } from "@/components/ui/inline-error";
import { LoadingState } from "@/components/ui/loading-state";
import { PageHeader } from "@/components/ui/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ContextPanel } from "@/components/repairs/ContextPanel";
import { ProposalPanel } from "@/components/repairs/ProposalPanel";
import { ResultsPanel } from "@/components/repairs/ResultsPanel";
import { ValidationPanel } from "@/components/repairs/ValidationPanel";
import { repairApi, RepairApiError } from "@/lib/repair-api";
import type { ContextInput, ManualProposalInput, Repair, RepairValidation, ValidationInput } from "@/lib/repair-api";
import type { WorkflowGraph } from "@/types/workflow";

export function RepairWorkspace({ workflowId, repairId }: { workflowId: string; repairId: string }) {
  const [repair, setRepair] = useState<Repair | null>(null);
  const [etag, setEtag] = useState<string | null>(null);
  const [validations, setValidations] = useState<RepairValidation[]>([]);
  const [activeTab, setActiveTab] = useState("context");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const initiatingControl = useRef<HTMLButtonElement | null>(null);

  const applyRepair = useCallback((next: Repair, nextEtag: string | null) => {
    setRepair(next);
    setEtag(nextEtag || `"repair:${next.id}:${next.revision}"`);
  }, []);

  const refresh = useCallback(async (showLoading = false) => {
    if (showLoading) setLoading(true);
    try {
      const response = await repairApi.get(repairId);
      applyRepair(response.data, response.etag);
      const selectedId = response.data.selected_validation_id;
      if (selectedId) {
        const result = await repairApi.getValidation(repairId, selectedId);
        setValidations((current) => [result.data, ...current.filter((row) => row.validation_id !== result.data.validation_id)]);
      } else {
        setValidations(response.data.validations);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load repair");
      setErrorCode(cause instanceof RepairApiError ? cause.code : "request_failed");
    } finally {
      setLoading(false);
    }
  }, [applyRepair, repairId]);

  useEffect(() => { void refresh(true); }, [refresh]);
  useEffect(() => {
    if (!repair || !["diagnosis_queued", "diagnosing", "validation_queued", "validating", "cancelling"].includes(repair.state)) return;
    const interval = window.setInterval(() => { void refresh(); }, 2000);
    return () => window.clearInterval(interval);
  }, [repair, refresh]);
  useEffect(() => {
    if (repair?.state === "proposal_ready") setActiveTab("proposal");
    if (repair?.state === "candidate_ready") setActiveTab("validation");
    if (repair?.state === "validation_queued" || repair?.state === "validating" || repair?.state === "results_ready" || repair?.state === "adopted") setActiveTab("results");
  }, [repair?.state]);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setErrorCode(null);
    setNotice(null);
    try { await action(); } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Repair action failed");
      setErrorCode(cause instanceof RepairApiError ? cause.code : "request_failed");
    } finally {
      setBusy(false);
      if (initiatingControl.current?.isConnected) initiatingControl.current.focus();
    }
  };

  const ensureEtag = () => {
    if (!etag) throw new Error("Refresh the repair to obtain its current ETag before mutating it.");
    return etag;
  };

  const contextSubmit = (input: ContextInput) => run(async () => {
    const result = await repairApi.createContext(repairId, input, ensureEtag());
    await refresh();
    setActiveTab("context");
    setNotice(`Preview ${result.data.context_hash} stored. No provider call was made.`);
  });

  const diagnoseSubmit = (instruction: string) => run(async () => {
    if (!repair?.active_context) throw new Error("Create and review a redacted context preview first.");
    await repairApi.diagnose(repairId, repair.active_context, instruction, ensureEtag());
    await refresh();
    setActiveTab("proposal");
    setNotice("Diagnosis queued as one durable job. It will not automatically evaluate or apply a patch.");
  });

  const proposalSubmit = (graph: WorkflowGraph, note: string, detachIds: string[]) => run(async () => {
    if (!repair) return;
    const body: ManualProposalInput = {
      base_version_id: repair.base_version_id,
      base_graph_hash: repair.base_graph_hash,
      proposed_graph: graph,
      source_proposal_id: repair.active_proposal?.proposal_id,
      note,
      detach_prompt_node_ids: detachIds,
    };
    await repairApi.createProposal(repairId, body, ensureEtag());
    await refresh();
    setActiveTab("proposal");
    setNotice("Server-validated proposal saved. No workflow version or live resource changed.");
  });

  const candidateSubmit = () => run(async () => {
    if (!repair) return;
    await repairApi.createCandidate(repairId, repair, ensureEtag());
    await refresh();
    setActiveTab("validation");
    setNotice("Unpublished candidate and immutable manifest pair created. The current draft is unchanged.");
  });

  const validationSubmit = (input: ValidationInput) => run(async () => {
    await repairApi.createValidation(repairId, input, ensureEtag());
    await refresh();
    setActiveTab("results");
    setNotice("One durable paired Experiment queued with its frozen snapshot, safety contract and thresholds.");
  });

  const cancelSubmit = (operation: "diagnosis" | "validation") => run(async () => {
    await repairApi.cancel(repairId, operation, ensureEtag());
    await refresh();
    setNotice("Cancellation recorded. Late responses cannot turn this attempt into a pass.");
  });

  const rebaseSubmit = () => run(async () => {
    if (!repair) return;
    await repairApi.rebase(repairId, repair, ensureEtag());
    await refresh();
    setActiveTab("context");
    setNotice("Repair rebound to the explicit current saved draft. Active proposal/candidate selection was cleared; historical attempts remain.");
  });

  const adoptSubmit = (mode: "validated" | "unvalidated", validation: RepairValidation | null) => run(async () => {
    if (!repair) return;
    if (!validation && mode === "unvalidated") throw new Error("Load the validation report and acknowledge its current reasons hash first.");
    await repairApi.adopt(repairId, repair, mode, validation, ensureEtag());
    await refresh();
    setActiveTab("results");
    setNotice(`${mode === "validated" ? "Validated" : "Unvalidated"} candidate adopted as the saved draft. Nothing was published or scheduled.`);
  });

  if (loading && !repair) return <div className="min-h-screen bg-background p-8"><LoadingState label="Loading repair workspace…" /></div>;
  if (!repair) return <main className="min-h-screen bg-background p-6"><div className="mx-auto max-w-3xl space-y-5"><PageHeader title="Repair unavailable" description="The source run or repair may be outside your ownership, expired, or unavailable." /><InlineQueryError message="Could not open the repair workspace." detail={error || undefined} onRetry={() => void refresh(true)} /><Button asChild variant="outline"><Link href={`/workflows/${workflowId}`}><ArrowLeft /> Back to workflow</Link></Button></div></main>;

  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-[1600px] space-y-6 p-4 sm:p-6 lg:p-8">
        <PageHeader
          title="Repair run"
          description="Human-directed diagnosis, candidate review, paired evidence and explicit draft adoption. No autonomous fixes or publishing."
          breadcrumb={<nav aria-label="Breadcrumb" className="flex items-center gap-2 text-xs text-muted"><Link className="hover:text-foreground" href={`/workflows/${workflowId}`}><ArrowLeft className="mr-1 inline size-3" /> Workflow</Link><span>/</span><span>Run {repair.source_run_id || "purged"}</span></nav>}
          actions={<><Badge variant="primary"><ShieldOff className="size-3" /> No live changes</Badge><Button variant="outline" size="sm" onClick={() => void refresh()} disabled={busy}><RefreshCw /> Refresh</Button></>}
        />

        <section aria-label="Repair provenance" className="grid gap-3 rounded-lg border border-border bg-surface p-4 sm:grid-cols-2 lg:grid-cols-5 text-xs">
          <div><span className="block text-subtle">Source run</span><strong className="mt-1 block break-all font-mono">{repair.source_run_id || "purged"}</strong></div>
          <div><span className="block text-subtle">Observed version</span><strong className="mt-1 block">v{repair.source.observed_version_number ?? "?"} · {repair.source.status}</strong></div>
          <div><span className="block text-subtle">Current repair base</span><strong className="mt-1 block">v{repair.base_version_number ?? "?"} · draft revision {repair.base_draft_revision}</strong></div>
          <div><span className="block text-subtle">Candidate</span><strong className="mt-1 block">{repair.candidate_version_id ? `v${repair.candidate_version_number ?? "?"} · unpublished` : "Not created"}</strong></div>
          <div><span className="block text-subtle">Published</span><strong className="mt-1 block">{repair.published_version_id ? "Pinned · unchanged" : "None"}</strong></div>
        </section>

        <div aria-live="polite" className="space-y-3">
          {notice && <Alert variant="success" title={notice} onDismiss={() => setNotice(null)} />}
          {error && <Alert variant={errorCode === "source_access_revoked" || errorCode === "context_expired" ? "warning" : "destructive"} title={errorCode === "base_changed" || errorCode === "repair_changed" ? "Repair input changed" : "Repair action failed"} description={<><p>{error}</p><p className="mt-1 text-xs">Error code: {errorCode || "unknown"}. No automatic retry, model call, adoption or publishing was attempted.</p></>} actions={errorCode === "base_changed" || repair.base_stale ? <Button variant="outline" size="sm" onClick={rebaseSubmit} disabled={busy || !repair.capabilities.rebase}>Explicitly rebase to current draft</Button> : <Button variant="outline" size="sm" onClick={() => void refresh()}>Refresh repair</Button>} />}
          {repair.base_stale && !error && <Alert variant="warning" title="Saved draft drift" description="Candidate creation, new validation and adoption are blocked. Historical proposals/results remain readable; rebasing clears active selection but never merges graphs." actions={<Button variant="outline" size="sm" onClick={rebaseSubmit} disabled={busy || !repair.capabilities.rebase}>Rebase explicitly</Button>} />}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted"><span>State: <strong className="text-foreground">{repair.state}</strong> · repair revision {repair.revision}</span>{repair.state === "diagnosis_queued" || repair.state === "diagnosing" ? <Button variant="outline" size="sm" onClick={() => cancelSubmit("diagnosis")} disabled={busy}>Cancel diagnosis</Button> : null}</div>

        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList className="w-full max-w-3xl" aria-label="Repair workflow">
            <TabsTrigger value="context">1. Context</TabsTrigger>
            <TabsTrigger value="proposal">2. Diagnosis & patch</TabsTrigger>
            <TabsTrigger value="validation">3. Validation setup</TabsTrigger>
            <TabsTrigger value="results">4. Results</TabsTrigger>
          </TabsList>
          <div className="mt-5">
            <TabsContent value="context"><ContextPanel repair={repair} onPreview={contextSubmit} onDiagnose={diagnoseSubmit} onCancel={() => cancelSubmit("diagnosis")} busy={busy} /></TabsContent>
            <TabsContent value="proposal"><ProposalPanel repair={repair} onCreateProposal={proposalSubmit} onCreateCandidate={candidateSubmit} busy={busy} /></TabsContent>
            <TabsContent value="validation"><ValidationPanel repair={repair} onRun={validationSubmit} busy={busy} /></TabsContent>
            <TabsContent value="results"><ResultsPanel repair={repair} validations={validations.length ? validations : repair.validations} onAdopt={adoptSubmit} onCancel={() => cancelSubmit("validation")} busy={busy} /></TabsContent>
          </div>
        </Tabs>
      </div>
    </main>
  );
}
