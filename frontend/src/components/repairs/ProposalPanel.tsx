"use client";

import { useMemo, useState } from "react";
import { GitBranch, PencilLine } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { SectionCard } from "@/components/ui/section-card";
import { Textarea } from "@/components/ui/textarea";
import type { PatchOperation, Repair } from "@/lib/repair-api";
import type { WorkflowGraph } from "@/types/workflow";

interface ProposalPanelProps {
  repair: Repair;
  onCreateProposal: (graph: WorkflowGraph, note: string, detachIds: string[]) => Promise<void>;
  onCreateCandidate: () => Promise<void>;
  busy: boolean;
}

function operationText(operation: PatchOperation): string {
  if (operation.op === "add_node") return `Added node ${operation.node_id}`;
  if (operation.op === "remove_node") return `Removed node ${operation.node_id}`;
  if (operation.op === "set_node_field") return `Changed ${operation.node_id} / ${operation.path || operation.field}`;
  return `${operation.op.replaceAll("_", " ")} ${operation.edge_id || operation.node_id || ""}`;
}

export function ProposalPanel({ repair, onCreateProposal, onCreateCandidate, busy }: ProposalPanelProps) {
  const proposal = repair.active_proposal;
  const [graphOverride, setGraphOverride] = useState<{ id: string; text: string } | null>(null);
  const [noteOverride, setNoteOverride] = useState<{ id: string; text: string } | null>(null);
  const [detachIds, setDetachIds] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const editIdentity = `${repair.base_version_id}:${proposal?.proposal_id ?? "none"}`;
  const sourceGraph = proposal?.proposed_graph || repair.base_version?.graph_json;
  const graphText = graphOverride?.id === editIdentity ? graphOverride.text : JSON.stringify(sourceGraph, null, 2);
  const note = noteOverride?.id === editIdentity ? noteOverride.text : proposal?.note || "";

  const submitManual = async () => {
    setParseError(null);
    let graph: WorkflowGraph;
    try {
      const parsed = JSON.parse(graphText) as unknown;
      if (!parsed || typeof parsed !== "object" || !("nodes" in parsed) || !("edges" in parsed) || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
        throw new Error("Graph must contain nodes and edges arrays.");
      }
      graph = parsed as WorkflowGraph;
    } catch (error) {
      setParseError(error instanceof Error ? error.message : "Invalid graph JSON");
      return;
    }
    await onCreateProposal(graph, note, detachIds.split(",").map((id) => id.trim()).filter(Boolean));
  };

  const operations = useMemo(() => proposal?.diff.operations || [], [proposal]);
  return (
    <div className="space-y-5">
      <Alert variant="info" title="Reviewed proposals are not executable branches" description="Manual and Assist graphs pass the same server-side allowlist, structural, dependency and mandatory-control checks. Only Create unpublished candidate stores a version." />
      {repair.base_stale && <Alert variant="warning" title="The current saved draft changed" description="This proposal remains readable, but candidate creation is blocked. Rebase explicitly and review a new diff; no automatic merge is performed." />}
      {repair.job?.status === "queued" || repair.job?.status === "running" ? <Alert variant="info" title={`Diagnosis ${repair.job.status}`} description="The durable job owns progress. Reloading this page restores the same job and never launches another diagnosis." /> : null}
      {repair.job?.status === "failed" && <Alert variant="destructive" title="Diagnosis failed" description={repair.job.error || "The provider or patch validation failed. No candidate was created; manual editing remains available."} />}

      {proposal && <div className="space-y-5">
        <SectionCard title="Diagnosis and uncertainty" description={`${proposal.origin === "assistant" ? "Assist proposal" : "Manual proposal"} · immutable #${proposal.ordinal}`} actions={<Badge variant="outline">{proposal.origin}</Badge>}>
          <div className="space-y-4 text-sm">
            {proposal.diagnosis.summary && <p>{proposal.diagnosis.summary}</p>}
            {proposal.diagnosis.observations?.map((observation, index) => <div key={index} className="rounded-md border border-border bg-surface-input p-3">
              <div className="mb-2"><Badge variant="outline">{String(observation.confidence || "supported")}</Badge></div>
              <p className="whitespace-pre-wrap leading-6 text-muted">{String(observation.text || observation.explanation || JSON.stringify(observation))}</p>
              {Array.isArray(observation.evidence_refs) && <p className="mt-2 break-all font-mono text-xs text-subtle">Evidence: {observation.evidence_refs.join(", ")}</p>}
            </div>)}
            {proposal.diagnosis.hypotheses && proposal.diagnosis.hypotheses.length > 0 && <div><h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-subtle">Hypotheses — not established causes</h3><ul className="list-disc space-y-1 pl-5 text-muted">{proposal.diagnosis.hypotheses.map((hypothesis, index) => <li key={index}>{String(hypothesis.title || hypothesis.text || "Hypothesis")}: {String(hypothesis.detail || hypothesis.confidence || "plausible")}</li>)}</ul></div>}
            <div className="grid gap-3 sm:grid-cols-3 text-xs text-muted">
              <div><strong className="block text-foreground">Why this addresses the observation</strong>{proposal.note || proposal.diagnosis.summary || "Review the field-level intervention below."}</div>
              <div><strong className="block text-foreground">What might regress</strong>Branch behavior, dependent prompts and untested cases require paired validation.</div>
              <div><strong className="block text-foreground">Historical/current differences</strong>The observed run is not the current base. Exact historical configuration is not assumed.</div>
            </div>
            {proposal.diagnosis.what_cannot_be_established && <p className="text-xs text-warning">{proposal.diagnosis.what_cannot_be_established}</p>}
          </div>
        </SectionCard>

        <SectionCard title="Field-level patch" description={`${operations.length} server-computed operations · all edits are reviewed together`} actions={<Badge variant="primary">SHA-256 reviewed</Badge>}>
          <div className="divide-y divide-border rounded-md border border-border">
            {operations.map((operation, index) => <div key={`${operation.op}-${operation.node_id || operation.edge_id}-${operation.path}-${index}`} className="p-3">
              <div className="flex items-center gap-2 text-xs"><Badge variant={operation.op.startsWith("remove") ? "destructive" : operation.op.startsWith("add") ? "success" : "warning"}>{operation.op.startsWith("remove") ? "removed" : operation.op.startsWith("add") ? "added" : "changed"}</Badge><span className="font-medium">{operationText(operation)}</span></div>
              {(operation.before !== undefined || operation.after !== undefined) && <div className="mt-2 grid gap-2 lg:grid-cols-2"><pre className="overflow-auto rounded bg-surface-input p-2 text-xs text-muted"><span className="text-subtle">Before</span>{"\n"}{JSON.stringify(operation.before, null, 2) || "unchanged hash"}</pre><pre className="overflow-auto rounded bg-surface-input p-2 text-xs"><span className="text-subtle">After</span>{"\n"}{JSON.stringify(operation.after, null, 2)}</pre></div>}
            </div>)}
          </div>
          <div className="mt-4 grid gap-3 text-xs text-muted sm:grid-cols-3">
            <div><strong className="block text-foreground">Prompt bindings</strong>{JSON.stringify(proposal.dependency_diff.prompt_bindings || [])}</div>
            <div><strong className="block text-foreground">Credential references</strong>{JSON.stringify(proposal.dependency_diff.credentials || [])}</div>
            <div><strong className="block text-foreground">Knowledge libraries</strong>{JSON.stringify(proposal.dependency_diff.knowledge_libraries || [])}</div>
          </div>
        </SectionCard>
      </div>}

      {!repair.candidate_version_id && <SectionCard title="Create unpublished candidate" description="Version numbering advances without advancing the saved draft. Published version, deployments, invoke keys and schedules remain unchanged.">
        <div className="space-y-4">
          <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /><span>I reviewed the complete graph, field diff and dependency changes. This creates an unpublished repair branch only.</span></label>
          <Button onClick={onCreateCandidate} disabled={busy || !proposal || !confirmed || !repair.capabilities.candidate}><GitBranch /> Create unpublished candidate</Button>
        </div>
      </SectionCard>}
      {repair.candidate_version_id && <Alert variant="success" title={`Repair candidate v${repair.candidate_version_number ?? "?"} is ready`} description="This branch is not the current draft and is not live. Continue to paired validation, or explicitly adopt it as an unvalidated draft from Results." />}

      <SectionCard title="Edit without Assist" description="Paste a complete graph or refine the current proposal. Unsupported fields, hidden identity/type changes, credential URLs, tools, code and control-bypass edits are rejected." actions={<PencilLine className="size-4 text-muted" />}>
        <div className="space-y-4">
          <div><Label htmlFor="repair-manual-graph">Complete proposed graph JSON</Label><Textarea id="repair-manual-graph" className="mt-1.5 min-h-[24rem] font-mono text-xs" value={graphText} onChange={(event) => setGraphOverride({ id: editIdentity, text: event.target.value })} spellCheck={false} /></div>
          {parseError && <p role="alert" className="text-sm text-destructive">{parseError}</p>}
          <div><Label htmlFor="repair-note">Repair rationale and residual risks</Label><Textarea id="repair-note" className="mt-1.5" maxLength={4000} value={note} onChange={(event) => setNoteOverride({ id: editIdentity, text: event.target.value })} placeholder="Why this change addresses the observation, and what could regress" /></div>
          <div><Label htmlFor="repair-detach">Explicit prompt-detachment node IDs (optional)</Label><Textarea id="repair-detach" className="mt-1.5 min-h-12 font-mono" value={detachIds} onChange={(event) => setDetachIds(event.target.value)} placeholder="classify, summarize" /><p className="mt-1 text-xs text-muted">Detachment is candidate-local. Inline the resolved immutable prompt template and edit it; the shared prompt registry is never changed.</p></div>
          <Button variant="outline" onClick={submitManual} disabled={busy || repair.base_stale}>Save reviewed manual proposal</Button>
        </div>
      </SectionCard>
    </div>
  );
}
