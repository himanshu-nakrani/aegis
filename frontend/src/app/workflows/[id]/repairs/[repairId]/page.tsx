"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import { Textarea } from "@/components/ui/textarea";
import { api, type RepairField, type RepairValidation } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";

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
        <h3 className="font-semibold">{titles[status] ?? status}</h3>
        <p className="text-xs text-muted">{summary.reason?.replaceAll("_", " ")}</p>
        <p className="mt-1 text-xs text-muted">
          {summary.comparable_cases ?? 0}/{summary.planned_cases ?? 0} comparable cases · {summary.regression_cases ?? 0} planned regressions
        </p>
      </div>
      {summary.cases?.map((item) => (
        <div key={item.ordinal} className="space-y-2 rounded border border-border p-3">
          <p className="text-sm font-medium">
            {item.origin === "repair_focal" ? "Focal case" : `Regression case ${item.ordinal - 1}`}
            {summary.regressed_cases?.includes(item.ordinal) && " · Regressed"}
          </p>
          <p className="break-words text-xs text-muted">Input: {JSON.stringify(item.input)} · Expected: {JSON.stringify(item.expected_output)}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded bg-surface-input p-2 text-xs">
              <strong>Current base, re-evaluated · {item.base_score}/5</strong>
              <pre className="mt-1 whitespace-pre-wrap break-words">{JSON.stringify(item.base_output)}</pre>
            </div>
            <div className="rounded bg-surface-input p-2 text-xs">
              <strong>Candidate, re-evaluated · {item.candidate_score}/5</strong>
              <pre className="mt-1 whitespace-pre-wrap break-words">{JSON.stringify(item.candidate_output)}</pre>
            </div>
          </div>
          <p className="text-xs text-muted">Paired score delta: {item.delta > 0 ? "+" : ""}{item.delta}</p>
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
  const [expected, setExpected] = useState("");
  const [datasetId, setDatasetId] = useState("");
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
  const dataset = useQuery({
    queryKey: queryKeys.dataset(datasetId), queryFn: () => api.getDataset(datasetId), enabled: !!datasetId,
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

  if (detail.isPending) return <p className="p-6 text-muted">Loading repair…</p>;
  if (!repair || repair.workflow_id !== id) return <p role="alert" className="p-6 text-destructive">Repair unavailable. {detail.error?.message}</p>;
  const latest = repair.validations[0];
  const approvalKey = JSON.stringify([datasetId, dataset.data?.revision, source.data?.input_text, expected]);
  const diagnosisPending = active(repair.diagnosis_job?.status ?? "");
  const busy = action.isPending || diagnosisPending || repair.base_stale || repair.state === "adopted";
  const selectedField = (field: RepairField) => {
    setEdit(field);
    setValue(Array.isArray(field.value) ? field.value.join("\n") : field.value ?? "");
  };
  const submitEdit = () => {
    if (!edit) return;
    const next = edit.field === "routes" || edit.field === "categories" ? value.split("\n").map((line) => line.trim()).filter(Boolean) : value;
    const graph = {
      ...repair.base_graph,
      nodes: repair.base_graph.nodes.map((node) => node.id === edit.node_id
        ? { ...node, data: { ...node.data, [edit.field]: next } } : node),
    };
    action.mutate(() => api.addRepairProposal(repairId, graph));
  };

  return (
    <main className="mx-auto max-w-5xl space-y-4 px-5 py-7 text-foreground">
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
                  {repair.editable_fields.map((field) => <option key={`${field.node_id}:${field.field}`} value={`${field.node_id}:${field.field}`}>{field.label} · {field.field}</option>)}
                </select>
              </label>
              {edit && <label className="block text-sm">Proposed value<Textarea value={value} onChange={(event) => setValue(event.target.value)} /></label>}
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
        <SectionCard title="3 · Freeze and validate" description="Exact match on the focal input and every selected regression case. Only verified local operations are permitted.">
          <div className="space-y-3 text-sm">
            <label className="block">Human expected output <span className="text-xs text-muted">(empty is an explicit answer)</span>
              <Textarea value={expected} onChange={(event) => { setExpected(event.target.value); setApproved(null); }} />
            </label>
            <label className="block">Regression dataset
              <select className="mt-1 block w-full rounded border border-border bg-surface-input p-2" value={datasetId}
                onChange={(event) => { setDatasetId(event.target.value); setApproved(null); }}>
                <option value="">Select an owned dataset</option>
                {datasets.data?.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.item_count} cases</option>)}
              </select>
            </label>
            {dataset.data && <details className="rounded border border-border p-2 text-xs" open>
              <summary>Evaluation data preview · dataset revision {dataset.data.revision}</summary>
              <p className="mt-1 break-words">Focal: {JSON.stringify(source.data?.input_text)} → {JSON.stringify(expected)}</p>
              {dataset.data.items.map((item) => <p key={item.id} className="break-words">{JSON.stringify(item.input_text)} → {item.expected_output === null ? "Missing expectation" : JSON.stringify(item.expected_output)}</p>)}
              <p className="text-muted">Both arms receive the same inputs. The exact-match evaluator is local; reference answers are not sent to Assist.</p>
            </details>}
            <label className="flex items-center gap-2"><input type="checkbox" checked={approved === approvalKey}
              onChange={(event) => setApproved(event.target.checked ? approvalKey : null)} /> I approve these inputs and expectations for paired validation.</label>
            <Button size="sm" disabled={busy || approved !== approvalKey || !source.data || !dataset.data?.items.length || Boolean(latest && active(latest.status))}
              onClick={() => dataset.data && action.mutate(() => api.validateRepair(repairId, expected, datasetId, dataset.data!.revision))}>Run paired validation</Button>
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
          {repair.state === "adopted" ? <p className="text-sm font-medium">Draft updated ({repair.adoption_mode}). <Link className="underline" href={`/workflows/${id}`}>Open selected draft in canvas</Link></p> : !active(latest.status) && <>
            <p className="text-xs text-muted">Published version and schedules stay unchanged.</p>
            {latest.status === "passed" ? <Button size="sm" disabled={busy}
              onClick={() => action.mutate(() => api.adoptRepair(repairId, repair.base_draft_revision, "validated"))}>Adopt as draft</Button>
              : <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={ack} onChange={(event) => setAck(event.target.checked)} /> No successful repair has been established.</label>
                <Button size="sm" variant="outline" disabled={busy || !ack}
                  onClick={() => action.mutate(() => api.adoptRepair(repairId, repair.base_draft_revision, "unvalidated"))}>Use candidate as unvalidated draft</Button>
              </div>}
          </>}
        </div>
      </SectionCard>}
    </main>
  );
}
