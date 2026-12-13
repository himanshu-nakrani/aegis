"use client";

import { useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ChevronLeft, ChevronRight, Pencil, Play, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { InlineQueryError } from "@/components/ui/inline-error";
import { Row } from "@/components/ui/row";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingState } from "@/components/ui/loading-state";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RowDeleteButton } from "@/components/ui/row-delete-button";
import { api, type EvalPreview, type RagPreview } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import type { EvalPreset } from "@/types/workflow";

const RAG_DIMS = ["context_precision", "faithfulness", "answer_relevance"] as const;

/** Keeps the editor + "Test on a sample" panel above the fold on busy accounts. */
const RUBRICS_PAGE_SIZE = 6;

const DIMS = ["faithfulness", "helpfulness", "relevance", "toxicity"] as const;
type Dim = (typeof DIMS)[number];
const DEFAULT_WEIGHTS: Record<Dim, number> = {
  faithfulness: 0.3,
  helpfulness: 0.3,
  relevance: 0.25,
  toxicity: 0.15,
};
const WEIGHT_RANGE_ERROR = "Each weight must be a number from 0 to 1.";

/** Weights stay raw input strings so a cleared field reads as blank, not 0. */
function toWeightDrafts(weights: Record<string, number>): Record<string, string> {
  return Object.fromEntries(Object.entries(weights).map(([dim, weight]) => [dim, String(weight)]));
}

function parseWeight(raw: string) {
  const trimmed = raw.trim();
  return trimmed === "" ? NaN : Number(trimmed);
}

function isWeightInRange(weight: number) {
  return weight >= 0 && weight <= 1;
}

type RubricDraft = {
  editingId: string | null;
  name: string;
  label: string;
  criteria: string;
  instruction: string;
  weights: Record<string, string>;
};

const EMPTY_DRAFT: RubricDraft = {
  editingId: null,
  name: "",
  label: "",
  criteria: "",
  instruction: "",
  weights: toWeightDrafts(DEFAULT_WEIGHTS),
};

function isSameDraft(current: RubricDraft, submitted: RubricDraft) {
  return (
    current.editingId === submitted.editingId &&
    current.name === submitted.name &&
    current.label === submitted.label &&
    current.criteria === submitted.criteria &&
    current.instruction === submitted.instruction &&
    Object.keys(current.weights).length === Object.keys(submitted.weights).length &&
    Object.entries(submitted.weights).every(([dim, weight]) => current.weights[dim] === weight)
  );
}

/**
 * Custom rubric editor: create, edit (per-dimension weights + criteria), and
 * test an LLM-judge rubric on a sample before wiring it into an evaluation node.
 */
export function EvalRubricCard() {
  const queryClient = useQueryClient();
  const baseId = useId();
  const fieldId = (name: string) => `${baseId}-${name}`;
  const deleteButtonId = (id: string) => fieldId(`delete-${id}`);
  const {
    data: presets = [],
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: queryKeys.evalPresets,
    queryFn: api.listEvalPresets,
  });
  const custom = presets.filter((p) => p.source === "custom");

  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(custom.length / RUBRICS_PAGE_SIZE));
  // Deleting the last row of the last page must not strand an empty page.
  const safePage = Math.min(page, pageCount - 1);
  const pageRubrics = custom.slice(
    safePage * RUBRICS_PAGE_SIZE,
    (safePage + 1) * RUBRICS_PAGE_SIZE
  );

  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const { editingId, name, label, criteria, instruction, weights } = draft;
  const parsedWeights = Object.fromEntries(
    Object.entries(weights).map(([dim, raw]) => [dim, parseWeight(raw)])
  );
  const invalidDims = new Set(DIMS.filter((dim) => !isWeightInRange(parsedWeights[dim])));
  const weightsAreValid = invalidDims.size === 0;
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<EvalPreset | null>(null);
  const deleteOpenerRef = useRef<{ button: HTMLButtonElement; index: number } | null>(null);

  const [sampleInput, setSampleInput] = useState("");
  const [sampleOutput, setSampleOutput] = useState("");
  const [sampleContext, setSampleContext] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<EvalPreview | null>(null);
  const [ragPreview, setRagPreview] = useState<RagPreview | null>(null);

  const updateDraft = (fields: Partial<RubricDraft>) => {
    setDraft((current) => ({ ...current, ...fields }));
  };

  const resetForm = () => setDraft(EMPTY_DRAFT);

  const startEdit = (preset: EvalPreset) => {
    updateDraft({
      editingId: preset.id,
      label: preset.label,
      criteria: preset.criteria,
      instruction: preset.instruction ?? "",
      weights: toWeightDrafts({ ...DEFAULT_WEIGHTS, ...preset.score_weights }),
    });
  };

  const save = async () => {
    if (!label.trim() || !criteria.trim()) {
      toast.error("Label and criteria are required");
      return;
    }
    if (!editingId && !name.trim()) {
      toast.error("Internal name is required");
      return;
    }
    if (!weightsAreValid) {
      toast.error(WEIGHT_RANGE_ERROR);
      return;
    }
    setSaving(true);
    try {
      let createdId: string | undefined;
      if (editingId) {
        await api.updateEvalPreset(editingId, {
          label: label.trim(),
          criteria: criteria.trim(),
          instruction: instruction.trim() || null,
          score_weights: parsedWeights,
        });
        toast.success("Rubric updated");
      } else {
        const created = await api.createEvalPreset({
          name: name.trim(),
          label: label.trim(),
          criteria: criteria.trim(),
          instruction: instruction.trim() || undefined,
          score_weights: parsedWeights,
        });
        createdId = created.id;
        toast.success("Rubric saved");
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.evalPresets });
      setDraft((current) => {
        if (isSameDraft(current, draft)) return EMPTY_DRAFT;
        if (createdId && current.editingId === null && current.name.trim() === name.trim()) {
          return { ...current, editingId: createdId };
        }
        return current;
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save rubric");
    } finally {
      setSaving(false);
    }
  };

  const runPreview = async () => {
    if (!sampleOutput.trim()) {
      toast.error("Add a sample output to score");
      return;
    }
    if (!weightsAreValid) {
      toast.error(WEIGHT_RANGE_ERROR);
      return;
    }
    setPreviewing(true);
    setPreview(null);
    setRagPreview(null);
    try {
      // When retrieved context is supplied, also score RAG-specific dimensions.
      const [result, rag] = await Promise.all([
        api.previewEvalPreset({
          input_text: sampleInput,
          output_text: sampleOutput,
          criteria: criteria.trim() || undefined,
          instruction: instruction.trim() || undefined,
          score_weights: parsedWeights,
        }),
        sampleContext.trim()
          ? api.previewRag({
              question: sampleInput,
              context: sampleContext,
              answer: sampleOutput,
            })
          : Promise.resolve(null),
      ]);
      setPreview(result);
      setRagPreview(rag);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Preview failed");
    } finally {
      setPreviewing(false);
    }
  };

  return (
    <SettingsSection
      id="settings-presets"
      title="Eval rubrics"
      description="Define reusable scoring criteria for evaluation nodes."
    >
      {isLoading ? (
        <LoadingState variant="list" />
      ) : isError ? (
        <InlineQueryError message="Couldn't load rubrics" onRetry={() => void refetch()} />
      ) : custom.length === 0 ? (
        <EmptyState
          compact
          icon={Pencil}
          title="No custom rubrics yet"
          description="Create a rubric to use it in evaluation nodes."
        />
      ) : (
        <div className="space-y-2">
          <ul className="divide-y divide-border overflow-hidden rounded-md border border-border">
            {pageRubrics.map((preset, index) => (
              <li key={preset.id}>
                <Row className="flex-col items-stretch gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{preset.label}</p>
                    <p className="mt-0.5 line-clamp-2 text-xs text-muted">{preset.criteria}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 self-end sm:self-auto">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => startEdit(preset)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      Edit
                    </Button>
                    <RowDeleteButton
                      id={deleteButtonId(preset.id)}
                      aria-label={`Delete rubric ${preset.label}`}
                      onClick={(event) => {
                        deleteOpenerRef.current = {
                          button: event.currentTarget,
                          index: safePage * RUBRICS_PAGE_SIZE + index,
                        };
                        setDeleteTarget(preset);
                      }}
                    />
                  </div>
                </Row>
              </li>
            ))}
          </ul>
          {custom.length > RUBRICS_PAGE_SIZE && (
            <div className="flex items-center justify-between gap-3">
              <p className="font-mono text-2xs tabular-nums text-muted">
                {safePage * RUBRICS_PAGE_SIZE + 1}–
                {Math.min((safePage + 1) * RUBRICS_PAGE_SIZE, custom.length)} of {custom.length}
              </p>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  disabled={safePage <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  aria-label="Previous rubrics page"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </Button>
                <span className="min-w-[3.5rem] text-center font-mono text-2xs tabular-nums text-muted">
                  {safePage + 1}/{pageCount}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  disabled={safePage >= pageCount - 1}
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  aria-label="Next rubrics page"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Editor form */}
      <div className="space-y-3 border-t border-border pt-4">
        <div className="flex items-center justify-between">
          <p className="text-micro">{editingId ? "Edit rubric" : "New rubric"}</p>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="focus-ring flex items-center gap-1 text-2xs text-muted hover:text-foreground"
            >
              <X className="h-3 w-3" /> Cancel edit
            </button>
          )}
        </div>
        {!editingId && (
          <div className="space-y-1.5">
            <Label htmlFor={fieldId("name")}>Internal name</Label>
            <Input
              id={fieldId("name")}
              value={name}
              onChange={(e) => updateDraft({ name: e.target.value })}
              placeholder="support_quality_v2"
            />
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor={fieldId("label")}>Display label</Label>
          <Input
            id={fieldId("label")}
            value={label}
            onChange={(e) => updateDraft({ label: e.target.value })}
            placeholder="Support Quality v2"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={fieldId("criteria")}>Criteria</Label>
          <Textarea
            id={fieldId("criteria")}
            rows={2}
            value={criteria}
            onChange={(e) => updateDraft({ criteria: e.target.value })}
            placeholder="Tone, accuracy, and resolution quality"
          />
        </div>
        <details className="rounded-md border border-border bg-surface-input p-3">
          <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-3 text-xs font-semibold text-foreground [&::-webkit-details-marker]:hidden">
            <span>Advanced scoring options</span>
            {weightsAreValid ? (
              <span className="text-2xs font-normal text-muted">
                {instruction.trim() ||
                DIMS.some((dim) => parsedWeights[dim] !== DEFAULT_WEIGHTS[dim])
                  ? "Configured"
                  : "Optional"}
              </span>
            ) : (
              <span className="text-2xs font-medium text-destructive">Check weights</span>
            )}
          </summary>
          <div className="mt-3 space-y-3 border-t border-border pt-3">
            <div className="space-y-1.5">
              <Label htmlFor={fieldId("instruction")}>LLM instruction (optional)</Label>
              <Textarea
                id={fieldId("instruction")}
                rows={2}
                value={instruction}
                onChange={(e) => updateDraft({ instruction: e.target.value })}
                placeholder="Override the default grading instruction"
              />
            </div>
            <div className="space-y-1.5">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold leading-5 text-foreground">
                Dimension weights
              </span>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {DIMS.map((dim) => (
                  <div key={dim} className="space-y-1">
                    <span className="block font-mono text-2xs lowercase text-muted">{dim}</span>
                    <Input
                      type="number"
                      min={0}
                      max={1}
                      step={0.05}
                      value={weights[dim]}
                      onChange={(e) => {
                        const weight = e.target.value;
                        setDraft((current) => ({
                          ...current,
                          weights: { ...current.weights, [dim]: weight },
                        }));
                      }}
                      aria-label={`${dim} weight`}
                      aria-invalid={invalidDims.has(dim) || undefined}
                      className="aria-[invalid=true]:border-destructive"
                      aria-describedby={invalidDims.has(dim) ? fieldId("weights-error") : undefined}
                    />
                  </div>
                ))}
              </div>
              {weightsAreValid ? (
                <p className="form-hint">
                  Weighted mean (toxicity inverted). Weights are normalized at scoring time.
                </p>
              ) : (
                <p
                  id={fieldId("weights-error")}
                  role="alert"
                  className="flex items-start gap-1.5 text-xs font-medium leading-relaxed text-destructive"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {WEIGHT_RANGE_ERROR}
                </p>
              )}
            </div>
          </div>
        </details>
        <Button
          type="button"
          size="sm"
          onClick={save}
          disabled={saving || !weightsAreValid}
          className="gap-1.5"
        >
          {editingId ? <Pencil className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
          {saving ? "Saving…" : editingId ? "Update rubric" : "Add rubric"}
        </Button>
      </div>

      {/* Test on a sample */}
      <details className="border-t border-border pt-4">
        <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-3 text-micro [&::-webkit-details-marker]:hidden">
          <span>Test on a sample</span>
          <span className="text-2xs font-normal text-muted">Optional</span>
        </summary>
        <div className="mt-3 space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <Textarea
            rows={2}
            value={sampleInput}
            onChange={(e) => setSampleInput(e.target.value)}
            placeholder="Sample input (optional)"
            aria-label="Sample input"
          />
          <Textarea
            rows={2}
            value={sampleOutput}
            onChange={(e) => setSampleOutput(e.target.value)}
            placeholder="Sample output to grade"
            aria-label="Sample output to grade"
          />
        </div>
        <Textarea
          rows={2}
          value={sampleContext}
          onChange={(e) => setSampleContext(e.target.value)}
          placeholder="Retrieved context (optional) — adds RAG metrics: context precision, faithfulness, answer relevance"
          aria-label="Retrieved context"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={runPreview}
          disabled={previewing}
          className="w-full gap-1.5 sm:w-auto"
        >
          <Play className="h-3.5 w-3.5" />
          {previewing ? "Scoring…" : "Score sample"}
        </Button>
        {/* Live region: scores, skip markers, and payload errors land here
            asynchronously long after the click that requested them. */}
        <div aria-live="polite" className="space-y-3">
          {preview && (
            <div className="rounded-lg border border-border bg-surface-input p-3">
              {preview.skipped ? (
                <p className="text-xs text-warning">{preview.message}</p>
              ) : preview.error ? (
                <p className="text-xs text-destructive">{preview.error}</p>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-3 font-mono text-2xs tabular-nums">
                    {DIMS.map((dim) => (
                      <span key={dim} className="text-muted">
                        {dim} <span className="text-foreground">{preview[dim] ?? "—"}</span>
                      </span>
                    ))}
                    <span className="text-muted">
                      aggregate{" "}
                      <span className="text-foreground">{preview.aggregate_score ?? "—"}</span>
                    </span>
                  </div>
                  {preview.reasoning && (
                    <p className="text-xs text-subtle">{preview.reasoning}</p>
                  )}
                </div>
              )}
            </div>
          )}
          {ragPreview && !ragPreview.skipped && !ragPreview.error && (
            <div className="rounded-lg border border-border bg-surface-input p-3">
              <p className="mb-1.5 text-micro">RAG metrics</p>
              <div className="flex flex-wrap gap-3 font-mono text-2xs tabular-nums">
                {RAG_DIMS.map((dim) => (
                  <span key={dim} className="text-muted">
                    {dim.replace(/_/g, " ")}{" "}
                    <span className="text-foreground">{ragPreview[dim] ?? "—"}</span>
                  </span>
                ))}
                <span className="text-muted">
                  aggregate{" "}
                  <span className="text-foreground">{ragPreview.rag_aggregate ?? "—"}</span>
                </span>
              </div>
              {ragPreview.reasoning && (
                <p className="mt-1.5 text-xs text-subtle">{ragPreview.reasoning}</p>
              )}
            </div>
          )}
        </div>
      </div>
      </details>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onCloseAutoFocus={(event) => {
          const opener = deleteOpenerRef.current;
          deleteOpenerRef.current = null;
          if (!opener) return;

          const pageIndex = opener.index - safePage * RUBRICS_PAGE_SIZE;
          const neighbor = pageRubrics[Math.min(pageIndex, pageRubrics.length - 1)];
          const target = opener.button.isConnected
            ? opener.button
            : (neighbor && document.getElementById(deleteButtonId(neighbor.id))) ??
              document.getElementById(fieldId("name")) ??
              document.getElementById(fieldId("label"));
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
        title="Delete rubric?"
        description={
          deleteTarget
            ? `"${deleteTarget.label}" will be removed. Evaluation nodes using it fall back to custom criteria.`
            : ""
        }
        confirmLabel={deleteTarget ? `Delete '${deleteTarget.label}'` : "Delete"}
        loadingLabel="Deleting rubric…"
        variant="destructive"
        onConfirm={async () => {
          if (!deleteTarget) return;
          try {
            await api.deleteEvalPreset(deleteTarget.id);
            await queryClient.invalidateQueries({ queryKey: queryKeys.evalPresets });
            if (editingId === deleteTarget.id) resetForm();
            toast.success("Rubric deleted");
          } catch (error) {
            toast.error(error instanceof Error ? error.message : "Failed to delete");
          }
        }}
      />
    </SettingsSection>
  );
}
