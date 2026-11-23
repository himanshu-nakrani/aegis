"use client";

import { useMemo, useState } from "react";
import { Eye, LockKeyhole, ShieldCheck } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SectionCard } from "@/components/ui/section-card";
import { Textarea } from "@/components/ui/textarea";
import type { ContextInput, Repair } from "@/lib/repair-api";

interface ContextPanelProps {
  repair: Repair;
  onPreview: (input: ContextInput) => Promise<void>;
  onDiagnose: (instruction: string) => Promise<void>;
  onCancel: () => Promise<void>;
  busy: boolean;
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : JSON.stringify(value, null, 2);
}

export function ContextPanel({ repair, onPreview, onDiagnose, onCancel, busy }: ContextPanelProps) {
  const [finalOutput, setFinalOutput] = useState(false);
  const [failedError, setFailedError] = useState(true);
  const [selectedNodes, setSelectedNodes] = useState("");
  const [provider, setProvider] = useState("google");
  const [model, setModel] = useState("gemini-2.5-flash");
  const [redactionId, setRedactionId] = useState("run.input");
  const [redactStart, setRedactStart] = useState("0");
  const [redactEnd, setRedactEnd] = useState("0");
  const [redactions, setRedactions] = useState<ContextInput["redactions"]>([]);
  const [instruction, setInstruction] = useState("Explain the observed issue and propose the smallest instruction change. Mark uncertainty explicitly.");
  const context = repair.active_context;

  const eligibleEvidence = useMemo(() => {
    const ids = (repair.context_inventory.evidence_index || []).map((row) => row.evidence_id);
    return Array.from(new Set(["run.input", "run.final_output", ...ids]));
  }, [repair.context_inventory.evidence_index]);

  const payload = (): ContextInput => ({
    include: {
      input: true,
      final_output: finalOutput,
      terminal_status: true,
      failed_node_error: failedError,
      node_ids: selectedNodes.split(",").map((id) => id.trim()).filter(Boolean),
      session_turn_ids: [],
      retrieved_source_ids: [],
      focal_expectation: false,
    },
    redactions,
    provider,
    model,
  });

  const addRedaction = () => {
    const start = Number(redactStart);
    const end = Number(redactEnd);
    if (!redactionId || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return;
    setRedactions((rows) => [...rows, { evidence_id: redactionId, start, end }]);
  };

  const previewText = context ? textValue(context.preview["run.input"]) : "";
  return (
    <div className="space-y-5">
      <Alert
        variant="info"
        icon={LockKeyhole}
        title="Review before any provider call"
        description="Creating a preview only stores the redacted selection. Diagnosis requires a separate consent-bound action below; editing manually never calls Assist."
      />

      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard title="Source observation" description="Historical trace, not the measured baseline. Cancelled runs are incomplete observations.">
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline">{repair.source.status}</Badge>
              <Badge variant="warning">Historical configuration unavailable</Badge>
            </div>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-xs">
              <dt className="text-muted">Source run</dt><dd className="font-mono break-all">{repair.source_run_id || "purged"}</dd>
              <dt className="text-muted">Observed version</dt><dd>{repair.source.observed_version_number ?? "unknown"}</dd>
              <dt className="text-muted">Current repair base</dt><dd>v{repair.base_version_number ?? "?"}</dd>
              <dt className="text-muted">Published</dt><dd>{repair.published_version_id ? "Pinned, unchanged" : "Not published"}</dd>
            </dl>
            <p className="text-xs leading-5 text-muted">{repair.source.historical_configuration_note}</p>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-input p-3 text-xs text-muted">{textValue(repair.context_inventory.current_base_fields?.["run.input"]) || "Input unavailable"}</pre>
          </div>
        </SectionCard>

        <SectionCard title="Selectable evidence" description="Input, status, failed-node errors and safe editable config are defaults. Other content is opt-in.">
          <div className="space-y-4">
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-1" checked={finalOutput} onChange={(event) => setFinalOutput(event.target.checked)} />
              <span><span className="font-medium">Final output</span><span className="block text-xs text-muted">Include the observed terminal output in the diagnosis bundle.</span></span>
            </label>
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-1" checked={failedError} onChange={(event) => setFailedError(event.target.checked)} />
              <span><span className="font-medium">Failed-node errors</span><span className="block text-xs text-muted">Other successful node payloads require explicit node IDs.</span></span>
            </label>
            <div>
              <Label htmlFor="repair-node-ids">Additional node IDs (comma-separated)</Label>
              <Input id="repair-node-ids" className="mt-1.5" value={selectedNodes} onChange={(event) => setSelectedNodes(event.target.value)} placeholder="classify, extract" />
            </div>
            <p className="text-xs leading-5 text-muted">Session turns and retrieved source text are unavailable until you supply reviewed turn IDs and current source-permission stamps. Credentials, headers, secrets, hidden reasoning and unrelated cases are never eligible.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><Label htmlFor="repair-provider">Assist provider</Label><Input id="repair-provider" className="mt-1.5" value={provider} onChange={(event) => setProvider(event.target.value)} /></div>
              <div><Label htmlFor="repair-model">Assist model</Label><Input id="repair-model" className="mt-1.5" value={model} onChange={(event) => setModel(event.target.value)} /></div>
            </div>
          </div>
        </SectionCard>
      </div>

      <SectionCard title="Redact selected text" description="Offsets refer to the immutable server inventory value. Stale or out-of-range offsets are rejected server-side.">
        <div className="grid gap-3 sm:grid-cols-[1fr_7rem_7rem_auto] sm:items-end">
          <div><Label htmlFor="redaction-evidence">Evidence field</Label><Input id="redaction-evidence" list="repair-evidence-fields" className="mt-1.5 font-mono" value={redactionId} onChange={(event) => setRedactionId(event.target.value)} /><datalist id="repair-evidence-fields">{eligibleEvidence.map((id) => <option key={id} value={id} />)}</datalist></div>
          <div><Label htmlFor="redaction-start">Start</Label><Input id="redaction-start" type="number" min={0} className="mt-1.5" value={redactStart} onChange={(event) => setRedactStart(event.target.value)} /></div>
          <div><Label htmlFor="redaction-end">End</Label><Input id="redaction-end" type="number" min={1} className="mt-1.5" value={redactEnd} onChange={(event) => setRedactEnd(event.target.value)} /></div>
          <Button variant="outline" onClick={addRedaction}>Add redaction</Button>
        </div>
        {redactions.length > 0 && <div className="mt-3 flex flex-wrap gap-2">{redactions.map((row, index) => <button key={`${row.evidence_id}-${index}`} className="rounded-md border border-border bg-surface-input px-2 py-1 text-xs" onClick={() => setRedactions((rows) => rows.filter((_, i) => i !== index))} aria-label={`Remove redaction ${index + 1}`}>{row.evidence_id}:{row.start}–{row.end} ×</button>)}</div>}
        <div className="mt-4 flex justify-end"><Button onClick={() => onPreview(payload())} disabled={busy}><Eye /> {context ? "Replace context preview" : "Review redacted preview"}</Button></div>
      </SectionCard>

      {context && <SectionCard title="Exact approved preview" description={`${context.provider}/${context.model} · estimate ${context.token_estimate.toLocaleString()} tokens · bounded diagnosis plus one correction`} actions={<Badge variant="primary">No provider call made</Badge>}>
        <div className="space-y-3">
          {context.omissions.length > 0 && <Alert variant="warning" title="Unavailable values were not substituted" description={context.omissions.map((item) => `${item.evidence_id}: ${item.reason}`).join("; ")} />}
          <div className="max-h-[28rem] overflow-auto rounded-md border border-border bg-surface-input">
            {Object.entries(context.preview).map(([id, value]) => <div key={id} className="border-b border-border/60 last:border-b-0"><div className="px-3 py-2 font-mono text-xs text-muted">{id}</div><pre className="whitespace-pre-wrap break-words px-3 pb-3 text-xs text-foreground">{textValue(value) || "unavailable"}</pre></div>)}
          </div>
          <div className="text-xs text-muted">Bundle hash: <span className="font-mono break-all">{context.context_hash}</span></div>
          <Textarea aria-label="Diagnosis instruction" value={instruction} onChange={(event) => setInstruction(event.target.value)} maxLength={4000} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-xl text-xs leading-5 text-muted"><ShieldCheck className="mr-1 inline size-4" /> Send only this exact hash to Assist with a 12,000-token and 90-second total budget. Changing the base, provider, model or selection requires a new preview and consent.</p>
            <div className="flex gap-2">
              {repair.state === "diagnosis_queued" || repair.state === "diagnosing" ? <Button variant="outline" onClick={onCancel} disabled={busy}>Cancel diagnosis</Button> : <Button onClick={() => onDiagnose(instruction)} disabled={busy || !instruction.trim() || !repair.capabilities.assist_diagnosis}>Analyze selected context</Button>}
            </div>
          </div>
          {!repair.capabilities.assist_diagnosis && <p className="text-xs text-warning">Assist is not configured. Edit without Assist remains available in Diagnosis & patch.</p>}
        </div>
      </SectionCard>}
      {!context && previewText && null}
    </div>
  );
}
