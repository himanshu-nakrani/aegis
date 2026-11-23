"use client";

import { useState } from "react";
import { FlaskConical } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SectionCard } from "@/components/ui/section-card";
import { Textarea } from "@/components/ui/textarea";
import type { Repair, ValidationInput } from "@/lib/repair-api";

interface ValidationPanelProps {
  repair: Repair;
  onRun: (input: ValidationInput) => Promise<void>;
  busy: boolean;
}

export function ValidationPanel({ repair, onRun, busy }: ValidationPanelProps) {
  const [datasetId, setDatasetId] = useState("");
  const [datasetRevision, setDatasetRevision] = useState("1");
  const [evaluatorJson, setEvaluatorJson] = useState(JSON.stringify({ evaluators: [{ key: "answer", eval_type: "exact", config: {} }], aggregation_weights: { answer: 1 } }, null, 2));
  const [expectedOutput, setExpectedOutput] = useState("");
  const [referenceFree, setReferenceFree] = useState(false);
  const [inputModified, setInputModified] = useState(false);
  const [modifiedInput, setModifiedInput] = useState("");
  const [sessionContext, setSessionContext] = useState("[]");
  const [minScore, setMinScore] = useState("4");
  const [caseScore, setCaseScore] = useState("4");
  const [improvement, setImprovement] = useState("0.5");
  const [maxDrop, setMaxDrop] = useState("0.25");
  const [caseDrop, setCaseDrop] = useState("0.5");
  const [minComparable, setMinComparable] = useState("1");
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [safetyMode, setSafetyMode] = useState<"read_only" | "fixtures">("read_only");
  const [fixtureSetId, setFixtureSetId] = useState("");
  const [tokens, setTokens] = useState("100000");
  const [cost, setCost] = useState("5");
  const [timeout, setTimeoutValue] = useState("900");
  const [consent, setConsent] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async () => {
    setFormError(null);
    if (!repair.manifests) {
      setFormError("Create the candidate and its immutable manifest pair first.");
      return;
    }
    let evaluatorConfig: Record<string, unknown>;
    let parsedSession: Array<Record<string, unknown>>;
    try {
      const parsed = JSON.parse(evaluatorJson) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Evaluator config must be an object.");
      evaluatorConfig = parsed as Record<string, unknown>;
      const history = JSON.parse(sessionContext) as unknown;
      if (!Array.isArray(history)) throw new Error("Session context must be an array.");
      parsedSession = history as Array<Record<string, unknown>>;
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Invalid validation JSON");
      return;
    }
    const supplementalCase: Record<string, unknown> = {
      source_run_id: repair.source_run_id,
      expected_output_source: referenceFree ? "reference_free" : "human",
      session_context: parsedSession,
      input_modified: inputModified,
      ...(inputModified ? { input_text: modifiedInput } : {}),
      ...(!referenceFree ? { expected_output: expectedOutput } : {}),
    };
    const minComparableCases = Number(minComparable);
    onRun({
      expected_draft_revision: repair.base_draft_revision,
      experiment: {
        workflow_id: repair.workflow_id,
        kind: "regression",
        purpose: "repair_validation",
        evaluation_snapshot_id: "created-from-reviewed-snapshot",
        candidate_manifest_id: repair.manifests.candidate_manifest_id,
        baseline_manifest_id: repair.manifests.base_manifest_id,
        validation_policy: {
          min_cases: 2,
          min_comparable_cases: minComparableCases,
          min_candidate_avg_score: Number(minScore),
          min_candidate_case_score: Number(caseScore),
          max_eval_drop: Number(maxDrop),
          max_case_eval_drop: Number(caseDrop),
          max_candidate_failure_rate: 0,
          max_new_failure_cases: 0,
          recovery_mode: recoveryMode,
        },
        execution_safety: { mode: safetyMode, fixture_set_id: fixtureSetId || null },
        budget: { max_total_tokens: Number(tokens), max_total_cost_usd: cost ? Number(cost) : null, timeout_seconds: Number(timeout) },
      },
      focal_policy: { focal_min_score: Number(minScore), focal_min_improvement: Number(improvement) },
      snapshot: {
        dataset_id: datasetId,
        expected_dataset_revision: Number(datasetRevision),
        evaluator_config: evaluatorConfig,
        supplemental_cases: [supplementalCase],
      },
      execution_consent: { execute_cases: true, send_exact_execution_preview: true, categories: ["focal_input", "approved_session_context", "owned_dataset_revision", "judge_reference"] },
    });
  };

  if (!repair.candidate_version_id) {
    return <Alert variant="info" title="Create a reviewed candidate first" description="Validation compares the immutable candidate against the current saved base, not the historical source run. Manifest resolution may block until the shared evidence engine is wired." />;
  }
  return (
    <div className="space-y-5">
      <Alert variant="warning" icon={FlaskConical} title="Separate execution consent required" description="The redacted diagnostic preview is not replayed. This form sends the reviewed original or explicitly modified focal input, approved session history, dataset revision and judge references to the shared Experiment engine." />
      {repair.base_stale && <Alert variant="warning" title="Base changed after candidate creation" description="A frozen old comparison may finish, but a new validation cannot start against a stale draft. Rebase and create a fresh reviewed candidate." />}

      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard title="Frozen focal and regression cases" description="Select an owned dataset belonging to this workflow and its complete current revision. At least one non-focal regression case is needed for a regression claim.">
          <div className="space-y-4">
            <div><Label htmlFor="repair-dataset">Dataset UUID</Label><Input id="repair-dataset" className="mt-1.5 font-mono" value={datasetId} onChange={(event) => setDatasetId(event.target.value)} placeholder="owned dataset id" /></div>
            <div><Label htmlFor="repair-dataset-revision">Expected dataset revision</Label><Input id="repair-dataset-revision" type="number" min={1} className="mt-1.5" value={datasetRevision} onChange={(event) => setDatasetRevision(event.target.value)} /></div>
            <div><Label htmlFor="repair-expectation">Human focal expectation</Label><Textarea id="repair-expectation" className="mt-1.5" value={expectedOutput} onChange={(event) => setExpectedOutput(event.target.value)} disabled={referenceFree} placeholder={referenceFree ? "Reference-free rubric selected" : "Never copied automatically from the observed output"} /><p className="mt-1 text-xs text-muted">An explicitly empty string is different from a missing expectation. Exact/reference checks still require an expectation.</p></div>
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1" checked={referenceFree} onChange={(event) => setReferenceFree(event.target.checked)} /><span>Use a declared reference-free rubric <span className="block text-xs text-warning">No reference answer; limited correctness evidence remains visible in results.</span></span></label>
            <div><Label htmlFor="repair-evaluators">Frozen evaluator configuration</Label><Textarea id="repair-evaluators" className="mt-1.5 min-h-40 font-mono text-xs" value={evaluatorJson} onChange={(event) => setEvaluatorJson(event.target.value)} /></div>
          </div>
        </SectionCard>

        <SectionCard title="Exact execution input review" description="Unchanged input is copied only after this approval. Modified input retains source-run identity and is labeled modified on both arms.">
          <div className="space-y-4">
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-input p-3 text-xs">{String(repair.context_inventory.current_base_fields?.["run.input"] || "Source input unavailable")}</pre>
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1" checked={inputModified} onChange={(event) => setInputModified(event.target.checked)} /><span>Use a supplemental modified focal input <span className="block text-xs text-muted">Both arms receive this same input; it is not presented as the original trace.</span></span></label>
            {inputModified && <Textarea aria-label="Modified focal input" className="min-h-32" value={modifiedInput} onChange={(event) => setModifiedInput(event.target.value)} />}
            <div><Label htmlFor="repair-session-context">Approved session context (JSON array)</Label><Textarea id="repair-session-context" className="mt-1.5 min-h-28 font-mono text-xs" value={sessionContext} onChange={(event) => setSessionContext(event.target.value)} /><p className="mt-1 text-xs text-muted">Arms receive identical frozen history in distinct isolated session/memory namespaces.</p></div>
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1" checked={consent} onChange={(event) => setConsent(event.target.checked)} /><span>I approve the exact displayed execution input, session context, dataset cases and judge references for one durable paired Experiment.</span></label>
          </div>
        </SectionCard>
      </div>

      <SectionCard title="Decision policy — frozen before execution" description="Scores use 1–5. Missing applicability, failed candidate arms, denied tools or absent fixtures are incomplete—not zero-score successes.">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <NumberField id="repair-focal-score" label="Focal/candidate average minimum" value={minScore} onChange={setMinScore} min={1} max={5} step={0.1} />
          <NumberField id="repair-case-score" label="Minimum score on every candidate case" value={caseScore} onChange={setCaseScore} min={1} max={5} step={0.1} />
          <NumberField id="repair-improvement" label="Minimum focal improvement" value={improvement} onChange={setImprovement} min={0} max={4} step={0.1} />
          <NumberField id="repair-max-drop" label="Maximum regression mean drop" value={maxDrop} onChange={setMaxDrop} min={0} max={4} step={0.05} />
          <NumberField id="repair-case-drop" label="Maximum per-case drop" value={caseDrop} onChange={setCaseDrop} min={0} max={4} step={0.1} />
          <NumberField id="repair-min-comparable" label="Minimum comparable cases" value={minComparable} onChange={setMinComparable} min={recoveryMode ? 0 : 1} max={10000} step={1} />
        </div>
        <label className="mt-4 flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1" checked={recoveryMode} onChange={(event) => { setRecoveryMode(event.target.checked); if (event.target.checked) setMinComparable("0"); else setMinComparable("1"); }} /><span>Absolute recovery mode <span className="block text-xs text-muted">Permits zero comparable cases only when the base is known to fail. Absolute candidate thresholds still apply; no paired improvement claim.</span></span></label>
      </SectionCard>

      <SectionCard title="Safety and budgets" description="Read-only allows only operator-classified safe operations. Fixtures require exact tool/schema/argument/ordinal matches and never fall back to network effects.">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <div><Label htmlFor="repair-safety">Execution safety</Label><select id="repair-safety" className="mt-1.5 h-9 w-full rounded-md border border-border bg-surface-input px-3 text-sm" value={safetyMode} onChange={(event) => setSafetyMode(event.target.value as "read_only" | "fixtures")}><option value="read_only">read_only</option><option value="fixtures">fixtures</option></select></div>
          <div><Label htmlFor="repair-fixture">Reviewed fixture set ID</Label><Input id="repair-fixture" className="mt-1.5 font-mono" value={fixtureSetId} onChange={(event) => setFixtureSetId(event.target.value)} disabled={safetyMode !== "fixtures"} /></div>
          <NumberField id="repair-budget-tokens" label="Total token ceiling" value={tokens} onChange={setTokens} min={1} max={10000000} step={1} />
          <NumberField id="repair-budget-cost" label="Maximum cost USD (blank: unbounded)" value={cost} onChange={setCost} min={0} max={100000} step={0.5} />
          <NumberField id="repair-budget-timeout" label="Timeout seconds" value={timeout} onChange={setTimeoutValue} min={1} max={86400} step={60} />
        </div>
        <p className="mt-3 text-xs text-muted">Unknown pricing cannot satisfy a currency stop. In-flight calls may finish after cancellation; estimates are not billed cost and unknown cost is never shown as $0.</p>
        <div className="mt-4 flex justify-end"><Button onClick={submit} disabled={busy || !consent || !datasetId || !repair.capabilities.validation}>Run paired validation</Button></div>
        {formError && <p role="alert" className="mt-3 text-sm text-destructive">{formError}</p>}
      </SectionCard>
    </div>
  );
}

function NumberField({ id, label, value, onChange, min, max, step }: { id: string; label: string; value: string; onChange: (value: string) => void; min: number; max: number; step: number }) {
  return <div><Label htmlFor={id}>{label}</Label><Input id={id} type="number" className="mt-1.5" value={value} onChange={(event) => onChange(event.target.value)} min={min} max={max} step={step} /></div>;
}
