"use client";

import { useState } from "react";
import { Check, EyeOff } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import type { Repair, RepairValidation, ValidationResult } from "@/lib/repair-api";

interface ResultsPanelProps {
  repair: Repair;
  validations: RepairValidation[];
  onAdopt: (mode: "validated" | "unvalidated", validation: RepairValidation | null) => Promise<void>;
  onCancel: () => Promise<void>;
  busy: boolean;
}

const verdictCopy: Record<string, { title: string; description: string }> = {
  improved: { title: "Measured improvement", description: "The frozen focal and regression requirements passed for this candidate/base/manifest set." },
  validated_recovery: { title: "Execution restored; focal quality delta unavailable", description: "Candidate quality was measured. Genuine baseline workflow failures remain unscored rather than receiving a stand-in value." },
  already_satisfied: { title: "Original issue not reproduced", description: "The current base already meets the frozen focal target; this does not claim the candidate fixed the historical run." },
  regressed: { title: "Candidate regressed", description: "One or more frozen regression or focal requirements failed. Validated adoption is unavailable." },
  target_not_met: { title: "Target not met", description: "Candidate quality or required coverage did not meet the frozen acceptance policy." },
  incomplete: { title: "Incomplete evidence", description: "Missing scores, blocked fixtures, failed arms or unavailable reduction cannot authorize a validated repair." },
};

function renderJson(value: unknown): string {
  return value === undefined ? "Not available" : JSON.stringify(value, null, 2);
}

function ReasonList({ result }: { result: ValidationResult | null }) {
  if (!result?.reasons?.length) return null;
  return <ul className="list-disc space-y-1 pl-5 text-sm text-muted">{result.reasons.map((reason, index) => <li key={index}>{typeof reason === "string" ? reason : reason.message || "Evidence requirement not met"}</li>)}</ul>;
}

export function ResultsPanel({ repair, validations, onAdopt, onCancel, busy }: ResultsPanelProps) {
  const [unvalidatedOpen, setUnvalidatedOpen] = useState(false);
  const [acknowledge, setAcknowledge] = useState(false);
  const selected = validations.find((row) => row.validation_id === repair.selected_validation_id) || validations.at(-1) || null;
  const result = selected?.result || null;
  const copy = verdictCopy[result?.classification || "incomplete"] || verdictCopy.incomplete;
  const validationActive = repair.state === "validation_queued" || repair.state === "validating";
  const canUnvalidatedAck = selected ? Boolean(selected.acknowledge_reasons_hash) : Boolean(repair.candidate_version_id);

  return (
    <div className="space-y-5">
      {!selected && <Alert variant="info" title="No paired validation yet" description="The candidate can remain a branch indefinitely. Setup freezes one snapshot and creates one durable Experiment per explicit click; original source output is not a baseline metric." />}
      {validationActive && <Alert variant="info" title={`Validation ${repair.state}`} description="Progress comes from the shared Experiment, not a browser timer. Reload restores the same IDs." actions={<Button variant="outline" size="sm" onClick={onCancel} disabled={busy}>Cancel validation</Button>} />}
      {repair.job?.status === "cancel_requested" && <Alert variant="warning" title="Cancellation requested" description="Late provider responses cannot turn this attempt into a passing repair. Committed candidate versions remain unchanged." />}

      {selected && <div className="space-y-5">
        <SectionCard title={copy.title} description={copy.description} actions={<Badge variant={result?.classification === "improved" || result?.classification === "validated_recovery" || result?.classification === "already_satisfied" ? "success" : result?.classification === "regressed" ? "destructive" : "warning"}>{selected.result?.classification || selected.result?.status || "unavailable"}</Badge>}>
          <div className="space-y-4">
            <dl className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div><dt className="text-muted">Experiment</dt><dd className="mt-1 break-all font-mono">{selected.experiment_id}</dd></div>
              <div><dt className="text-muted">Snapshot</dt><dd className="mt-1 break-all font-mono">{selected.evaluation_snapshot_id}</dd></div>
              <div><dt className="text-muted">Focal case</dt><dd className="mt-1 break-all font-mono">{selected.focal_case_id}</dd></div>
              <div><dt className="text-muted">Policy hash</dt><dd className="mt-1 break-all font-mono">{selected.decision_policy_hash}</dd></div>
            </dl>
            <ReasonList result={result} />
            {result?.classification === "validated_recovery" && Number(result.coverage?.comparable_cases || 0) === 0 && <Alert variant="warning" title="Absolute-only recovery; no paired quality comparison" description="Candidate absolute quality is reported, but regression improvement cannot be claimed." />}
          </div>
        </SectionCard>

        <div className="grid gap-5 xl:grid-cols-2">
          <SectionCard title="Current base, re-evaluated" description={`Base manifest ${selected.base_manifest_id}`} flush bodyClassName="max-h-[36rem] overflow-auto">
            <pre className="p-4 whitespace-pre-wrap break-words font-mono text-xs text-muted">{renderJson(result?.base || result?.coverage || result?.summary)}</pre>
          </SectionCard>
          <SectionCard title="Candidate, re-evaluated" description={`Candidate manifest ${selected.candidate_manifest_id}`} flush bodyClassName="max-h-[36rem] overflow-auto">
            <pre className="p-4 whitespace-pre-wrap break-words font-mono text-xs text-muted">{renderJson(result?.candidate || result?.focal || result?.regression || result?.summary)}</pre>
          </SectionCard>
        </div>

        <SectionCard title="Per-case paired evidence" description="Reference availability, execution success and content applicability remain separate. Null deltas and NOT_APPLICABLE are not numeric scores." flush>
          {result?.items?.length ? <div className="overflow-x-auto"><table className="w-full text-left text-xs"><thead className="border-b border-border text-subtle"><tr><th className="px-3 py-2">Case</th><th className="px-3 py-2">Base outcome</th><th className="px-3 py-2">Candidate outcome</th><th className="px-3 py-2">Delta / reason</th></tr></thead><tbody>{result.items.map((item, index) => <tr key={String(item.case_id || index)} className="border-b border-border/60"><td className="px-3 py-2 font-mono">{String(item.case_id || item.id || index + 1)}</td><td className="max-w-md px-3 py-2"><pre className="whitespace-pre-wrap text-muted">{renderJson(item.base || item.baseline)}</pre></td><td className="max-w-md px-3 py-2"><pre className="whitespace-pre-wrap">{renderJson(item.candidate)}</pre></td><td className="px-3 py-2">{renderJson(item.delta ?? item.reasons ?? item.reason)}</td></tr>)}</tbody></table></div> : <p className="p-4 text-sm text-muted">Shared per-case items are not available in this reduction. The complete Experiment link is <a className="text-primary underline" href={`/workflows/${repair.workflow_id}?experiment=${selected.experiment_id}`}>Experiment {selected.experiment_id}</a>; aggregate data alone cannot infer missing reasons.</p>}
        </SectionCard>

        <SectionCard title="Explicit draft adoption" description="Published version, deployments, invoke keys and schedules stay unchanged. A later ordinary save does not inherit this repair's evidence.">
          <div className="space-y-4">
            {repair.base_stale && <Alert variant="warning" title="Adoption blocked by draft drift" description="Rebase explicitly and re-evaluate the fresh candidate. This report remains historical; no three-way merge is attempted." />}
            {repair.state === "adopted" ? <Alert variant="success" title={`Candidate adopted as ${repair.adoption_mode || "unvalidated"} draft`} description="No live behavior changed. Open the saved draft in the canvas; publishing still requires an independent release check." actions={<Button asChild><a href={`/workflows/${repair.workflow_id}`}>Open adopted draft</a></Button>} /> : <div className="flex flex-wrap gap-3">
              <Button onClick={() => onAdopt("validated", selected)} disabled={busy || !selected.adoption.validated || !repair.capabilities.adopt}><Check /> Adopt validated candidate as draft</Button>
              <Button variant="outline" onClick={() => setUnvalidatedOpen((value) => !value)} disabled={!repair.capabilities.adopt}><EyeOff /> Use as unvalidated draft</Button>
            </div>}
            {unvalidatedOpen && repair.state !== "adopted" && <div className="rounded-md border border-warning/30 bg-warning/10 p-4 space-y-3">
              <h3 className="text-sm font-semibold">No successful repair is established</h3>
              <p className="text-sm text-muted">Adopt ordinary authoring content only after acknowledging every current failure/coverage reason. This cannot mint a pass or bypass a release gate.</p>
              <ReasonList result={result} />
              {!result && <p className="text-sm text-muted">No validation report exists; the candidate is explicitly unvalidated.</p>}
              <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1" checked={acknowledge} onChange={(event) => setAcknowledge(event.target.checked)} /><span>I acknowledge the listed reasons and that published schedules stay unchanged.</span></label>
              <Button variant="outline" onClick={() => onAdopt("unvalidated", selected)} disabled={busy || !acknowledge || !canUnvalidatedAck || repair.base_stale}>Adopt unvalidated draft</Button>
            </div>}
          </div>
        </SectionCard>
      </div>}

      <details className="rounded-lg border border-border bg-surface p-4">
        <summary className="cursor-pointer text-sm font-semibold">Originally observed run — historical only</summary>
        <div className="mt-4 space-y-3 text-sm text-muted"><p>No delta arrow compares this trace to the candidate. It supplies diagnostic observations, not measured baseline evidence.</p><pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-input p-3 text-xs">{renderJson(repair.context_inventory.current_base_fields?.["run.final_output"] || repair.source)}</pre></div>
      </details>

      <SectionCard title="All validation attempts" description="Older snapshots and policies remain visible; changing a rubric creates a new attempt rather than relabeling old evidence." flush>
        <div className="divide-y divide-border">{validations.length ? validations.map((validation) => <a key={validation.validation_id} href={`#validation-${validation.validation_id}`} className="block p-4 hover:bg-surface-hover"><div className="flex flex-wrap items-center justify-between gap-3"><span className="font-mono text-xs">{validation.validation_id}</span><Badge variant="outline">{validation.result?.classification || validation.result?.status || "unknown"}</Badge></div><p className="mt-2 break-all text-xs text-muted">{validation.evaluation_snapshot_id} · {validation.experiment_id}</p></a>) : <p className="p-4 text-sm text-muted">No validation attempts.</p>}</div>
      </SectionCard>
    </div>
  );
}
