"use client";

import { useState } from "react";
import Link from "next/link";
import { X } from "lucide-react";
import { InspectorSection } from "@/components/canvas/inspector/InspectorSection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@/lib/query-keys";
import type { AgentToolReference, NodeData, WorkflowGraph } from "@/types/workflow";

interface SupervisorWorkersEditorProps {
  data: NodeData;
  graph?: WorkflowGraph;
  workflowId?: string;
  fieldErrors?: Record<string, string>;
  onChange: (patch: Partial<NodeData>) => void;
}

export function SupervisorWorkersEditor({ data, graph, workflowId, fieldErrors = {}, onChange }: SupervisorWorkersEditorProps) {
  const workflows = useQuery({ queryKey: queryKeys.workflows, queryFn: () => api.listWorkflows() });
  const candidates = graph?.nodes.filter((node) => node.id !== data.label && ["agent", "supervisor", "tool"].includes(node.data.nodeType)) ?? [];
  const workflowsById = new Map((workflows.data || []).map((workflow) => [workflow.id, workflow]));
  const [workerId, setWorkerId] = useState("");
  const refs = data.tools ?? [];
  const candidatesById = new Map(candidates.map((node) => [node.id, node]));
  const addWorker = (id: string) => {
    if (!id || refs.some((ref) => ref.kind === "node" && ref.nodeId === id)) return;
    const node = candidatesById.get(id);
    onChange({ tools: [...refs, { kind: "node", nodeId: id, description: node?.data.label }] });
    setWorkerId("");
  };
  const update = (index: number, patch: Pick<AgentToolReference, "requireApproval"> & { description?: string; inputTemplate?: string }) => {
    onChange({ tools: refs.map((ref, row) => {
      if (row !== index) return ref;
      if (ref.kind === "node") return { ...ref, description: patch.description, requireApproval: patch.requireApproval };
      if (ref.kind === "workflow") return { ...ref, description: patch.description, inputTemplate: patch.inputTemplate, requireApproval: patch.requireApproval };
      return ref;
    }) });
  };
  const remove = (index: number) => onChange({ tools: refs.filter((_, row) => row !== index) });
  const updateNumber = (field: "maxDelegations" | "maxToolIterations" | "tokenBudget", raw: string) => {
    const value = Number(raw);
    onChange({ [field]: raw === "" ? undefined : Number.isSafeInteger(value) && value > 0 ? value : undefined });
  };
  return (
    <InspectorSection title="Supervisor orchestration">
      <p className="form-hint">The supervisor chooses specialist workers or saved sub-workflows, delegates focused tasks, and synthesizes their results. Worker declarations remain disconnected from Trigger → End edges.</p>
      <div className="space-y-2">
        <Label>Specialist worker declarations</Label>
        <Select value={workerId || "__none__"} onValueChange={(value) => { setWorkerId(value === "__none__" ? "" : value); if (value !== "__none__") addWorker(value); }}>
          <SelectTrigger className="w-full"><SelectValue placeholder="Add a canvas worker" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="__none__">Add a canvas worker</SelectItem>
            {candidates.map((node) => <SelectItem key={node.id} value={node.id}>{node.data.label} · {node.data.nodeType}</SelectItem>)}
          </SelectContent>
        </Select>
        {!graph && <p className="text-xs text-destructive">Canvas topology is unavailable; worker selection is disabled.</p>}
      </div>
      <div className="space-y-2" aria-label="Configured workers">
        {refs.filter((ref) => ref.kind === "node").map((ref) => {
          const index = refs.indexOf(ref);
          const node = graph?.nodes.find((candidate) => candidate.id === ref.nodeId);
          return <div key={`${ref.nodeId}-${index}`} className="space-y-2 rounded-lg border border-border bg-surface-input p-3">
            <div className="flex items-start justify-between gap-2"><div><p className="text-sm">{node?.data.label || ref.nodeId}</p><p className="text-xs text-muted">{node?.data.nodeType || "missing"} · {ref.nodeId}</p></div><Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Remove worker" onClick={() => remove(index)}><X className="h-3.5 w-3.5" /></Button></div>
            {!node && <p className="text-xs text-destructive">Worker declaration is missing.</p>}
            <Label htmlFor={`worker-description-${index}`}>Delegation guidance</Label>
            <Input id={`worker-description-${index}`} value={ref.description || ""} onChange={(event) => update(index, { description: event.target.value })} placeholder="When and why to use this worker" />
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={ref.requireApproval || false} onChange={(event) => update(index, { requireApproval: event.target.checked })} />Require approval before delegation</label>
          </div>;
        })}
        {refs.filter((ref) => ref.kind === "workflow").map((ref) => {
          const index = refs.indexOf(ref);
          return <div key={`${ref.workflowId}-${index}`} className="space-y-2 rounded-lg border border-border bg-surface-input p-3">
            <div className="flex items-start justify-between gap-2"><div><p className="text-sm">Sub-workflow · {workflowsById.get(ref.workflowId)?.name || ref.workflowId}</p><Link className="text-xs underline" href={`/workflows/${ref.workflowId}`}>Open workflow</Link></div><Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Remove sub-workflow" onClick={() => remove(index)}><X className="h-3.5 w-3.5" /></Button></div>
            <Label htmlFor={`workflow-description-${index}`}>Delegation guidance</Label><Input id={`workflow-description-${index}`} value={ref.description || ""} onChange={(event) => update(index, { description: event.target.value })} />
            <Label htmlFor={`workflow-input-${index}`}>Input expression</Label><Textarea id={`workflow-input-${index}`} rows={2} value={ref.inputTemplate || "{{last_output}}"} onChange={(event) => update(index, { inputTemplate: event.target.value })} />
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={ref.requireApproval || false} onChange={(event) => update(index, { requireApproval: event.target.checked })} />Require approval before delegation</label>
          </div>;
        })}
      </div>
      <div className="space-y-2"><Label htmlFor="add-subworkflow">Saved sub-workflow</Label><Select onValueChange={(id) => { if (!refs.some((ref) => ref.kind === "workflow" && ref.workflowId === id)) onChange({ tools: [...refs, { kind: "workflow", workflowId: id, description: workflowsById.get(id)?.name, inputTemplate: "{{last_output}}" }] }); }}><SelectTrigger id="add-subworkflow" className="w-full"><SelectValue placeholder="Add a sub-workflow" /></SelectTrigger><SelectContent>{(workflows.data || []).filter((workflow) => workflow.id !== workflowId).map((workflow) => <SelectItem key={workflow.id} value={workflow.id}>{workflow.name}</SelectItem>)}</SelectContent></Select>{workflows.isError && <p className="text-xs text-destructive">Could not load workflows.</p>}</div>
      <div className="grid grid-cols-3 gap-3"><div><Label htmlFor="maxDelegations">Delegations</Label><Input id="maxDelegations" type="number" min={1} max={32} value={data.maxDelegations ?? ""} placeholder="4" onChange={(event) => updateNumber("maxDelegations", event.target.value)} />{fieldErrors.maxDelegations && <p className="text-xs text-destructive">{fieldErrors.maxDelegations}</p>}</div><div><Label htmlFor="maxToolIterations">Tool rounds</Label><Input id="maxToolIterations" type="number" min={1} value={data.maxToolIterations ?? ""} placeholder="8" onChange={(event) => updateNumber("maxToolIterations", event.target.value)} /></div><div><Label htmlFor="tokenBudget">Token budget</Label><Input id="tokenBudget" type="number" min={1} value={data.tokenBudget ?? ""} placeholder="8192" onChange={(event) => updateNumber("tokenBudget", event.target.value)} /></div></div>
      <p className="form-hint">Configure 1–20 workers. Delegation defaults to 4 calls, tool rounds to 8, and the shared token budget to 8192. Cycles and invalid child graphs fail validation/execution rather than recursing.</p>
    </InspectorSection>
  );
}
