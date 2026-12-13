"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Wrench } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineQueryError } from "@/components/ui/inline-error";
import { SectionCard } from "@/components/ui/section-card";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiRequestError, type RepairField, type RepairValidation, type RepairValidationOptions } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import type { WorkflowGraph } from "@/types/workflow";

const active = (status: string) => status === "queued" || status === "running";
const titles: Record<string, string> = {
  passed: "Measured improvement",
  already_satisfied: "Original issue not reproduced in current base",
  failed: "Candidate target not met",
  regressed: "Regression detected",
  incomplete: "Incomplete evidence",
  cancelled: "Validation cancelled",
  queued: "Validation queued",
  running: "Validation running",
};

function Result({ validation }: { validation: RepairValidation }) {
  const { status, summary } = validation;
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div>
        <h3 className="font-semibold">{summary.purpose === "release_check" ? `Release check: ${status}` : summary.recovery_notice ?? titles[status] ?? status}</h3>
        {summary.comparison_notice && <p className="text-xs text-muted">{summary.comparison_notice}</p>}
        {summary.reference_notice && <p className="text-xs text-muted">{summary.reference_notice}</p>}
        <p className="text-xs text-muted">{summary.reason?.replaceAll("_", " ")}</p>
        <p className="mt-1 text-xs text-muted">
          {summary.comparable_cases ?? 0}/{summary.planned_cases ?? 0} comparable cases · {summary.regression_cases ?? 0} planned regressions
        </p>
        {summary.coverage && <p className="text-xs text-muted">
          {summary.coverage.scored_applicable_arms}/{summary.coverage.required_applicable_arms} applicable arms scored · {summary.coverage.finished_arms}/{summary.coverage.planned_arms} arms finished · {summary.coverage.baseline_not_applicable} baseline arms not applicable
        </p>}
        {summary.selection?.focal_used_during_repair && <p className="text-xs text-muted">Focal case used during repair; not held out.</p>}
        {!!summary.selection?.prior_dataset_snapshots && <p className="text-xs text-muted">Regression dataset reused; not independent validation.</p>}
      </div>
      {summary.cases?.map((item) => (
        <div key={item.ordinal} className="space-y-2 rounded border border-border p-3">
          <p className="text-sm font-medium">
            {item.origin === "repair_focal" ? "Focal case" : `Regression case ${item.ordinal - 1}`}
            {summary.regressed_cases?.includes(item.ordinal) && " · Regressed"}
          </p>
          <p className="break-words text-xs text-muted">
            Input: {JSON.stringify(item.input)}{summary.evaluator !== "valid_json" ? ` · Expected: ${JSON.stringify(item.expected_output)}` : ""}
            {item.session_context === "frozen" && " · With frozen session history"}
            {item.historically_session_scoped && item.session_context === "context_free" && " · Context-free; historical session not replayed"}
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded bg-surface-input p-2 text-xs">
              <strong>Current base, re-evaluated · {item.base_score === null ? "Execution failed; no quality score" : `${item.base_score}/5`}</strong>
              <pre className="mt-1 whitespace-pre-wrap break-words">{JSON.stringify(item.base_output)}</pre>
            </div>
            <div className="rounded bg-surface-input p-2 text-xs">
              <strong>Candidate, re-evaluated · {item.candidate_score === null ? "Execution failed; no quality score" : `${item.candidate_score}/5`}</strong>
              <pre className="mt-1 whitespace-pre-wrap break-words">{JSON.stringify(item.candidate_output)}</pre>
            </div>
          </div>
          <p className="text-xs text-muted">Paired score delta: {item.delta === null ? "Unavailable" : `${item.delta > 0 ? "+" : ""}${item.delta}`}</p>
        </div>
      ))}
      <details className="break-all text-xs text-muted">
        <summary>Frozen evidence IDs</summary>
        <p>Snapshot {validation.snapshot_id}</p>
        <p>Base manifest {validation.base_manifest_id}</p>
        <p>Candidate manifest {validation.candidate_manifest_id}</p>
      </details>
    </div>
  );
}

export default function RepairPage({ params }: { params: { id: string; repairId: string } }) {
  const { id, repairId } = params;
  const client = useQueryClient();
  const [selections, setSelections] = useState(["trace"]);
  const [manual, setManual] = useState(false);
  const [edit, setEdit] = useState<RepairField | null>(null);
  const [value, setValue] = useState("");
  const [branchEdges, setBranchEdges] = useState<WorkflowGraph["edges"]>([]);
  const [expected, setExpected] = useState("");
  const [evaluator, setEvaluator] = useState<RepairValidationOptions["evaluator"]>("exact");
  const [mode, setMode] = useState<RepairValidationOptions["mode"]>("paired");
  const [useHistory, setUseHistory] = useState(false);
  const [datasetId, setDatasetId] = useState("");
  const [releaseCheckId, setReleaseCheckId] = useState<string | null>(null);
  const [releaseCheckDatasetId, setReleaseCheckDatasetId] = useState("");
  const [approved, setApproved] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const detail = useQuery({
    queryKey: queryKeys.runRepair(repairId),
    queryFn: () => api.getRunRepair(repairId),
    refetchInterval: (query) => {
      const current = query.state.data;
      return current && (active(current.diagnosis_job?.status ?? "") ||
        current.validations.some((row) => active(row.status))) ? 1500 : false;
    },
  });
  const repair = detail.data;
  const source = useQuery({
    queryKey: queryKeys.run(repair?.source_run_id ?? ""),
    queryFn: () => api.getRun(repair!.source_run_id!),
    enabled: !!repair?.source_run_id,
  });
  const context = useQuery({
    queryKey: queryKeys.repairContext(repairId, selections),
    queryFn: () => api.getRepairContext(repairId, selections),
    enabled: repair?.workflow_id === id && !repair.candidate_version_id,
  });
  const datasets = useQuery({
    queryKey: queryKeys.datasets(id), queryFn: () => api.listDatasets(id),
    enabled: !!repair?.candidate_version_id,
  });
  const validationContext = useQuery({
    queryKey: queryKeys.repairValidationContext(repairId),
    queryFn: () => api.getRepairValidationContext(repairId),
    enabled: Boolean(repair?.candidate_version_id && repair.state !== "adopted" && repair.state !== "evidence_erased"),
  });
  const dataset = useQuery({
    queryKey: queryKeys.dataset(datasetId), queryFn: () => api.getDataset(datasetId), enabled: !!datasetId,
  });
  const releaseCheckDataset = useQuery({
    queryKey: queryKeys.dataset(releaseCheckDatasetId),
    queryFn: () => api.getDataset(releaseCheckDatasetId),
    enabled: !!releaseCheckDatasetId,
  });
  const startReleaseCheck = useMutation({
    mutationFn: ({ datasetId: selectedDatasetId, revision }: { datasetId: string; revision: number }) =>
      api.createReleaseCheck(repairId, selectedDatasetId, revision),
    onSuccess: (result) => {
      setReleaseCheckId(result.id);
      client.invalidateQueries({ queryKey: queryKeys.runRepair(repairId) });
      toast.success("Release check started");
    },
    onError: (err, variables) => {
      void client.invalidateQueries({ queryKey: queryKeys.dataset(variables.datasetId) });
      toast.error(err instanceof Error ? err.message : "Failed to start release check");
    },
  });
  const action = useMutation({
    mutationFn: (perform: () => Promise<unknown>) => perform(),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.runRepair(repairId) }),
        client.invalidateQueries({ queryKey: queryKeys.workflow(id) }),
        client.invalidateQueries({ queryKey: queryKeys.workflowVersions(id) }),
      ]);
    },
  });

  const loading = detail.isPending && !detail.isFetched;
  if (!repair || repair.workflow_id !== id) {
    const notFound = (repair && repair.workflow_id !== id) ||
      (detail.error instanceof ApiRequestError && detail.error.status === 404);

    return (
      <div className={loading ? undefined : "page-container"}>
        {loading && <p className="p-6 text-muted">Loading repair…</p>}
        <div role="status">
          {!loading && notFound && (
            <EmptyState
              className="pb-4 sm:pb-4"
              icon={Wrench}
              title="Repair not found"
              description="This repair may have been deleted, belong to another workflow, or be unavailable to you."
            />
          )}
        </div>
        <div role="alert">
          {!loading && !notFound && (
            <EmptyState
              className="pb-4 sm:pb-4"
              variant="error"
              title="Couldn't load repair"
              description="The repair details couldn't be loaded. Try again, or return to the workflow canvas."
            />
          )}
        </div>
        {!loading && (
          <div className="flex flex-col items-center justify-center gap-2 px-8 pb-8 sm:flex-row sm:flex-wrap sm:px-10 sm:pb-10">
            {!notFound && (
              <Button
                type="button"
                disabled={detail.isFetching}
                onClick={() => detail.refetch()}
              >
                {detail.isFetching ? "Retrying…" : "Retry"}
              </Button>
            )}
            <Button asChild variant="outline">
              <Link href={`/workflows/${id}`}>← Back to canvas</Link>
            </Button>
          </div>
        )}
      </div>
    );
  }
  const latest = repair.validations[0];
  const releaseCheckDatasetLoading =
    Boolean(releaseCheckDatasetId) && releaseCheckDataset.isPending && !releaseCheckDataset.isFetched;
  const releaseCheckDatasetError =
    Boolean(releaseCheckDatasetId) &&
    (releaseCheckDataset.isError || (releaseCheckDataset.isPending && releaseCheckDataset.isFetched));
  const releaseCheckDatasetEmpty =
    Boolean(releaseCheckDatasetId) &&
    releaseCheckDataset.isSuccess &&
    !releaseCheckDataset.isFetching &&
    releaseCheckDataset.data.items.length === 0;
  const releaseCheckRetryState: "idle" | "retrying" | "failed" = releaseCheckDataset.isFetching
    ? "retrying"
    : releaseCheckDataset.isError && releaseCheckDataset.errorUpdateCount > 1
      ? "failed"
      : "idle";
  const historyHash = useHistory ? validationContext.data?.history_hash ?? undefined : undefined;
  const approvalKey = JSON.stringify([datasetId, dataset.data?.revision, source.data?.input_text, expected, evaluator, mode, historyHash]);
  const diagnosisPending = active(repair.diagnosis_job?.status ?? "");
  const busy = action.isPending || diagnosisPending || repair.base_stale || repair.state === "adopted";
  const selectedField = (field: RepairField) => {
    setEdit(field);
    setValue(Array.isArray(field.value) ? field.value.join("\n") : field.value ?? "");
    setBranchEdges(field.field === "routes" || field.field === "categories"
      ? repair.base_graph.edges.filter((edge) => edge.source === field.node_id && (edge.data?.route ?? edge.label) !== "error")
      : []);
  };
  const proposedRoutes = value.split("\n").map((line) => line.trim()).filter(Boolean);
  const submitEdit = () => {
    if (!edit) return;
    const next = edit.field === "routes" || edit.field === "categories" ? proposedRoutes : value;
    const graph = {
      ...repair.base_graph,
      nodes: repair.base_graph.nodes.map((node) => {
        if (node.id !== edit.node_id) return node;
        const data = { ...node.data, [edit.field]: next };
        if (edit.detach_prompt) {
          delete data.promptRef;
          delete data.prompt_ref;
        }
        return { ...node, data };
      }),
      edges: repair.base_graph.edges.map((edge) => branchEdges.find((changed) => changed.id === edge.id) ?? edge),
    };
    action.mutate(() => api.addRepairProposal(repairId, graph));
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 px-5 py-7 text-foreground">
      <header className="space-y-2">
        <Link href={`/workflows/${id}`} className="text-xs text-muted hover:text-foreground">← Back to canvas</Link>
        <h1 className="text-2xl font-semibold tracking-tight">Fix this run</h1>
        <p className="text-sm text-muted">Review a patch, compare it against the saved draft, then explicitly choose whether to adopt it.</p>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-border px-2 py-1">Observed run · {repair.source_version_number ? `v${repair.source_version_number}` : "version unavailable"}</span>
          <span className="rounded border border-border px-2 py-1">Saved base · v{repair.base_version_number}</span>
          <span className="rounded border border-border px-2 py-1">Published · {repair.published_version_number ? `v${repair.published_version_number}` : "none"}</span>
        </div>
        {repair.base_stale && <p role="alert" className="text-sm text-destructive">The saved draft changed. Open a new repair from the source run.</p>}
        {action.error && <p role="alert" className="text-sm text-destructive">{action.error.message}</p>}
      </header>

      {!repair.candidate_version_id && (
        <SectionCard title="1 · Review diagnostic context" description="Opening this view does not run the workflow or send content to Assist.">
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap gap-4">
              {["trace", "input", "output"].map((key) => (
                <label key={key} className="flex items-center gap-2">
                  <input type="checkbox" checked={selections.includes(key)} onChange={(event) =>
                    setSelections((prev) => (event.target.checked ? [...prev, key] : prev.filter((item) => item !== key)).sort())
                  } /> {key === "trace" ? "Trace metadata" : key === "input" ? "Input excerpt" : "Output excerpt"}
                </label>
              ))}
            </div>
            {context.error && <p role="alert" className="text-destructive">{context.error.message}</p>}
            {context.data && (
              <ul className="space-y-1 rounded bg-surface-input p-3 text-xs">
                {context.data.evidence.map((entry) => (
                  <li key={entry.id} className="whitespace-pre-wrap break-words"><strong>{entry.id.startsWith("result:") ? "Node result" : entry.id}:</strong> {entry.text ?? "Unavailable"}</li>
                ))}
              </ul>
            )}
            <p className="text-xs text-muted">Analyze sends only this selected evidence and bounded draft configuration to {context.data?.model ?? "Assist"}.</p>
            {context.data && <p className="text-xs text-muted">Diagnosis limit: {context.data.max_total_tokens.toLocaleString()} tokens · {context.data.timeout_seconds}s.</p>}
            {diagnosisPending && <p role="status" className="text-xs text-muted">Diagnosis {repair.diagnosis_job?.status}…</p>}
            {repair.diagnosis_job?.reason && <p role="alert" className="text-xs text-destructive">Diagnosis did not complete: {repair.diagnosis_job.reason.replaceAll("_", " ")}.</p>}
            <details className="text-xs text-muted">
              <summary>Editable draft configuration sent to Assist</summary>
              {context.data?.editable_fields.map((field) => <p key={`${field.node_id}:${field.field}`} className="break-words">{field.label} · {field.field}: {field.value}</p>)}
            </details>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy || !context.data || context.isFetching}
                onClick={() => context.data && action.mutate(() => api.diagnoseRepair(repairId, context.data!))}>Analyze selected context</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setManual(true)}>Edit without Assist</Button>
            </div>
          </div>
        </SectionCard>
      )}

      {(manual || repair.proposal) && (
        <SectionCard title="2 · Review the proposed patch" description="The proposal does not save or execute a workflow version.">
          <div className="space-y-3">
            {repair.proposal?.diagnosis && <div className="space-y-1 rounded border border-border p-3 text-sm">
              <strong>Hypothesis, not a confirmed cause</strong>
              <p>{repair.proposal.diagnosis.hypothesis}</p>
              {repair.proposal.diagnosis.evidence.map((ref) => <p key={ref.id} className="text-xs text-muted">Evidence: {ref.text ?? "Unavailable"}</p>)}
            </div>}
            {!repair.candidate_version_id && (manual || Boolean(repair.proposal)) && <>
              <label className="block text-sm">Editable field
                <select className="mt-1 block w-full rounded border border-border bg-surface-input p-2" value={edit ? `${edit.node_id}:${edit.field}` : ""}
                  onChange={(event) => {
                    const field = repair.editable_fields.find((item) => `${item.node_id}:${item.field}` === event.target.value);
                    if (field) selectedField(field); else setEdit(null);
                  }}>
                  <option value="">Select a field</option>
                  {repair.editable_fields.map((field) => <option key={`${field.node_id}:${field.field}`} value={`${field.node_id}:${field.field}`}>
                    {field.label} · {field.detach_prompt ? "Detach and edit prompt copy" : field.field}
                  </option>)}
                </select>
              </label>
              {edit && <label className="block text-sm">Proposed value<Textarea value={value} onChange={(event) => setValue(event.target.value)} /></label>}
              {edit?.detach_prompt && <p className="text-xs text-muted">Only the candidate uses this inline copy. The shared prompt stays unchanged.</p>}
              {branchEdges.map((edge) => (
                <div key={edge.id} className="flex flex-wrap gap-2 text-xs">
                  <label>Route for {edge.id}{" "}
                    <select className="rounded border border-border bg-surface-input p-1" value={edge.data?.route ?? edge.label ?? ""}
                      onChange={(event) => setBranchEdges((edges) => edges.map((item) => item.id === edge.id ? {
                        ...item,
                        ...(item.label === undefined ? {} : { label: event.target.value }),
                        ...(item.data?.route === undefined && item.label !== undefined ? {} : { data: { ...item.data, route: event.target.value } }),
                      } : item))}>
                      {!proposedRoutes.includes(edge.data?.route ?? edge.label ?? "") && <option value={edge.data?.route ?? edge.label ?? ""}>Choose a valid route</option>}
                      {proposedRoutes.map((route, index) => <option key={index} value={route}>{route}</option>)}
                    </select>
                  </label>
                  <label>Destination{" "}
                    <select className="rounded border border-border bg-surface-input p-1" value={edge.target}
                      onChange={(event) => setBranchEdges((edges) => edges.map((item) => item.id === edge.id ? { ...item, target: event.target.value } : item))}>
                      {repair.base_graph.nodes.filter((node) => node.id !== edge.source && node.data.nodeType !== "trigger")
                        .map((node) => <option key={node.id} value={node.id}>{node.data.label ?? node.id}</option>)}
                    </select>
                  </label>
                </div>
              ))}
              <Button size="sm" variant="outline" disabled={busy || !edit} onClick={submitEdit}>Review manual proposal</Button>
            </>}
            {repair.proposal?.changes.map((change) => <div key={`${change.node_id}:${change.field}`} className="rounded border border-border p-2 text-xs">
              <p className="font-medium">{change.node_id} · {change.field}</p>
              <div className="mt-1 grid gap-2 sm:grid-cols-2">
                <pre className="whitespace-pre-wrap break-words bg-surface-input p-2">Before: {JSON.stringify(change.before)}</pre>
                <pre className="whitespace-pre-wrap break-words bg-surface-input p-2">After: {JSON.stringify(change.after)}</pre>
              </div>
            </div>)}
            {repair.proposal && !repair.candidate_version_id && <Button size="sm" disabled={busy || !repair.proposal.changes.length}
              onClick={() => action.mutate(() => api.createRepairCandidate(repairId, repair.proposal!.id))}>Create unpublished candidate</Button>}
            {repair.candidate_version_id && <p className="text-xs text-muted">Candidate saved separately. Draft and published version unchanged.</p>}
          </div>
        </SectionCard>
      )}

      {repair.candidate_version_id && repair.state !== "adopted" && (
        <SectionCard title="3 · Freeze and validate" description="Both versions use the same frozen cases and local evaluator. Unsafe operations are blocked.">
          <div className="space-y-3 text-sm">
            <label className="block">Evaluator{" "}
              <select className="rounded border border-border bg-surface-input p-1" value={evaluator}
                onChange={(event) => { setEvaluator(event.target.value as RepairValidationOptions["evaluator"]); setApproved(null); }}>
                <option value="exact">Exact match</option>
                <option value="valid_json">Valid JSON (reference-free rubric)</option>
              </select>
            </label>
            {evaluator === "valid_json" && <p className="text-xs text-muted">No reference answer; limited correctness evidence</p>}
            {evaluator === "exact" && <label className="block">Human expected output <span className="text-xs text-muted">(empty is an explicit answer)</span>
              <Textarea value={expected} onChange={(event) => { setExpected(event.target.value); setApproved(null); }} />
            </label>}
            <label className="block">Comparison mode{" "}
              <select className="rounded border border-border bg-surface-input p-1" value={mode}
                onChange={(event) => { setMode(event.target.value as RepairValidationOptions["mode"]); setApproved(null); }}>
                <option value="paired">Paired comparison</option>
                <option value="absolute_recovery">Allow absolute-only recovery when the base fails</option>
              </select>
            </label>
            {validationContext.data?.session_scoped && <details className="rounded border border-border p-2 text-xs" open>
              <summary>Historical session context</summary>
              {validationContext.data.available ? <>
                {validationContext.data.history.map((turn, index) => <p key={index} className="my-1 break-words">
                  {JSON.stringify(turn.input)} → {JSON.stringify(turn.output)}
                </p>)}
                <label className="flex items-center gap-2"><input type="checkbox" checked={useHistory}
                  onChange={(event) => { setUseHistory(event.target.checked); setApproved(null); }} /> Replay this frozen history in isolated sessions.</label>
              </> : <p>Historical context is unavailable. Validation will be context-free.</p>}
            </details>}
            <label className="block">Regression dataset
              <select className="mt-1 block w-full rounded border border-border bg-surface-input p-2" value={datasetId}
                onChange={(event) => { setDatasetId(event.target.value); setApproved(null); }}>
                <option value="">Select an owned dataset</option>
                {datasets.data?.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.item_count} cases</option>)}
              </select>
            </label>
            {dataset.data && <details className="rounded border border-border p-2 text-xs" open>
              <summary>Evaluation data preview · dataset revision {dataset.data.revision}</summary>
              <p className="mt-1 break-words">Focal: {JSON.stringify(source.data?.input_text)}{evaluator === "exact" ? ` → ${JSON.stringify(expected)}` : ""}</p>
              {dataset.data.items.map((item) => <p key={item.id} className="break-words">{JSON.stringify(item.input_text)}
                {evaluator === "exact" ? ` → ${item.expected_output === null ? "Missing expectation" : JSON.stringify(item.expected_output)}` : ""}
              </p>)}
              <p className="text-muted">Both arms receive the same inputs. Reference answers are not sent to Assist or the workflow.</p>
            </details>}
            <label className="flex items-center gap-2"><input type="checkbox" checked={approved === approvalKey}
              onChange={(event) => setApproved(event.target.checked ? approvalKey : null)} /> I approve these cases and comparison settings for validation.</label>
            <Button size="sm" disabled={busy || approved !== approvalKey || (useHistory && !historyHash) || !source.data || !dataset.data?.items.length || Boolean(latest && active(latest.status))}
              onClick={() => dataset.data && action.mutate(() => api.validateRepair(repairId, {
                evaluator, mode, dataset_id: datasetId, dataset_revision: dataset.data!.revision,
                expected_output: evaluator === "exact" ? expected : undefined, history_hash: historyHash,
              }))}>Run validation</Button>
            {latest && active(latest.status) && <Button className="ml-2" size="sm" variant="outline" disabled={action.isPending}
              onClick={() => action.mutate(() => api.cancelRepairValidation(repairId, latest.id))}>Cancel validation</Button>}
          </div>
        </SectionCard>
      )}

      {latest && <SectionCard title="4 · Measured results" description="The observed run is historical context, not a baseline measurement.">
        <div className="space-y-3" aria-live="polite">
          {repair.validations.map((validation) => <Result key={validation.id} validation={validation} />)}
          <details className="rounded border border-border p-3 text-sm">
            <summary>Originally observed run</summary>
            <p className="break-words text-xs text-muted">{source.data?.status}: {source.data?.final_output ?? "No recorded output"}</p>
            {repair.source_run_id && <Link className="text-xs underline" href={`/runs/${repair.source_run_id}`}>Open run trace</Link>}
          </details>
          {repair.state === "adopted" && repair.candidate_version_id && (
            <div className="space-y-4">
              <p className="text-sm font-medium">Draft updated ({repair.adoption_mode}). <Link className="underline" href={`/workflows/${id}`}>Open selected draft in canvas</Link></p>
              {!releaseCheckId && (
                <div className="space-y-3 rounded border border-border p-3">
                  <p className="text-sm font-medium">Publish evaluated version</p>
                  <p className="text-xs text-muted">Run a release check to verify the repair against a held-out regression dataset before publishing.</p>
                  <label className="block text-sm">Regression dataset
                    <select className="mt-1 block w-full rounded border border-border bg-surface-input p-2" value={releaseCheckDatasetId}
                      onChange={(event) => setReleaseCheckDatasetId(event.target.value)}>
                      <option value="">Select an owned dataset</option>
                      {datasets.data?.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.item_count} cases</option>)}
                    </select>
                  </label>
                  {releaseCheckDatasetLoading && (
                    <p role="status" className="text-xs text-muted">Loading dataset details…</p>
                  )}
                  {releaseCheckDatasetError && (
                    <InlineQueryError
                      message="Couldn't load dataset details"
                      detail={releaseCheckDataset.error instanceof Error ? releaseCheckDataset.error.message : undefined}
                      retryState={releaseCheckRetryState}
                      onRetry={() => {
                        void releaseCheckDataset.refetch({ cancelRefetch: false });
                      }}
                    />
                  )}
                  {releaseCheckDatasetId && releaseCheckDataset.data && !releaseCheckDatasetError && (
                    <details className="rounded border border-border p-2 text-xs">
                      <summary>Evaluation data preview · dataset revision {releaseCheckDataset.data.revision}</summary>
                      <p className="mt-1 text-muted">Release check validates the adopted draft against this held-out dataset.</p>
                    </details>
                  )}
                  {releaseCheckDatasetEmpty && (
                    <p className="text-xs text-muted">This dataset has no evaluation cases.</p>
                  )}
                  <Button
                    size="sm"
                    disabled={
                      !releaseCheckDatasetId ||
                      releaseCheckDataset.isFetching ||
                      !releaseCheckDataset.data?.items.length ||
                      releaseCheckDatasetError ||
                      action.isPending ||
                      startReleaseCheck.isPending
                    }
                    onClick={() => {
                      if (!releaseCheckDataset.data) return;
                      startReleaseCheck.mutate({
                        datasetId: releaseCheckDatasetId,
                        revision: releaseCheckDataset.data.revision,
                      });
                    }}
                  >
                    {startReleaseCheck.isPending ? "Starting release check…" : "Run release check"}
                  </Button>
                </div>
              )}
              {releaseCheckId && (
                <div className="space-y-3">
                  {(() => {
                    // Find the validation that matches the release check we created
                    const releaseValidation = repair.validations.find((v) => v.id === releaseCheckId);
                    const status = releaseValidation?.status ?? "queued";
                    if (active(status)) {
                      return <p className="text-sm text-muted">Release check {status}...</p>;
                    }
                    if (status === "passed") {
                      return (
                        <div className="space-y-2">
                          <p className="text-sm font-medium text-green-600">Release check passed</p>
                          <Button size="sm" disabled={action.isPending}
                            onClick={async () => {
                              try {
                                const result = await api.publishVersion(id, repair.candidate_version_id!, releaseCheckId);
                                toast.success(`Published v${result.published_version_number}`);
                                client.invalidateQueries({ queryKey: queryKeys.runRepair(repairId) });
                                client.invalidateQueries({ queryKey: queryKeys.workflow(id) });
                                client.invalidateQueries({ queryKey: queryKeys.published(id) });
                                client.invalidateQueries({ queryKey: queryKeys.workflowVersions(id) });
                              } catch (err) {
                                toast.error(err instanceof Error ? err.message : "Failed to publish");
                              }
                            }}>
                            Publish evaluated version
                          </Button>
                        </div>
                      );
                    }
                    if (status === "failed" || status === "regressed") {
                      return (
                        <div className="space-y-2">
                          <p className="text-sm font-medium text-destructive">Release check {status}</p>
                          {releaseValidation?.summary?.regressed_cases?.length ? (
                            <div className="rounded border border-border p-2 text-xs">
                              <p className="font-medium">Failing cases:</p>
                              {releaseValidation.summary.regressed_cases.map((ordinal) => {
                                const caseInfo = releaseValidation.summary.cases?.find((c) => c.ordinal === ordinal);
                                return caseInfo ? (
                                  <div key={ordinal} className="mt-2 pl-2 border-l border-border">
                                    <p className="text-muted">Input: {JSON.stringify(caseInfo.input)}</p>
                                    <p className="text-muted">Base: {JSON.stringify(caseInfo.base_output)}</p>
                                    <p className="text-muted">Candidate: {JSON.stringify(caseInfo.candidate_output)}</p>
                                  </div>
                                ) : null;
                              })}
                            </div>
                          ) : null}
                          <p className="text-xs text-muted">Fix the repair or try a different dataset before publishing.</p>
                        </div>
                      );
                    }
                    return null;
                  })()}
                </div>
              )}
            </div>
          )}
          {repair.state !== "adopted" && !active(latest?.status) && (
            <>
              <p className="text-xs text-muted">Published version and schedules stay unchanged.</p>
              {latest.status === "passed" ? <Button size="sm" disabled={busy}
                onClick={() => action.mutate(() => api.adoptRepair(repairId, repair.base_draft_revision, "validated"))}>Adopt as draft</Button>
                : <div className="space-y-2">
                  <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={ack} onChange={(event) => setAck(event.target.checked)} /> No successful repair has been established.</label>
                  <Button size="sm" variant="outline" disabled={busy || !ack}
                    onClick={() => action.mutate(() => api.adoptRepair(repairId, repair.base_draft_revision, "unvalidated"))}>Use candidate as unvalidated draft</Button>
                </div>}
            </>
          )}
        </div>
      </SectionCard>}
    </div>
  );
}
