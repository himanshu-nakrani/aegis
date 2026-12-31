"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Page } from "@/components/layout/Page";
import { Activity, ClipboardList, Download, ThumbsDown, ThumbsUp, Wrench } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Breadcrumbs } from "@/components/ui/breadcrumbs";
import { Button } from "@/components/ui/button";
import { ApiConnectionState } from "@/components/ui/connection-state";
import { SectionCard } from "@/components/ui/section-card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Alert } from "@/components/ui/alert";
import { InlineQueryError } from "@/components/ui/inline-error";
import { OutputBlock } from "@/components/ui/output-block";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatCard } from "@/components/ui/stat-card";
import { EvalScoresChart } from "@/components/results/EvalScoresChart";
import { GuardrailEventsPanel } from "@/components/results/GuardrailEventsPanel";
import { TraceIdBadge } from "@/components/observability/TraceIdBadge";
import { TraceTimeline } from "@/components/runs/TraceTimeline";
import { ExplainFailureCallout } from "@/components/runs/ExplainFailureCallout";
import { FixThisRun } from "@/components/runs/FixThisRun";
import { ApprovalMetadata, type PendingApprovalMetadata } from "@/components/runs/ApprovalMetadata";
import { DatasetExamples } from "@/components/runs/DatasetExamples";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, ApiRequestError, type AnnotationTask } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { formatCostUsd, formatDurationMs } from "@/lib/format";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/format-date";
import { isTerminalRunStatus } from "@/components/canvas/graph-utils";
import { repairApi } from "@/lib/repair-api";
import { runStatusLabel, runStatusVariant } from "@/lib/run-status";
import type { EvalScores, LlmCall, NodeResult, WorkflowRun } from "@/types/workflow";
import { cn } from "@/lib/utils";
import { useDocumentTitle } from "@/hooks/use-document-title";

function mergeNodeResult(existing: NodeResult[], event: Record<string, unknown>): NodeResult[] {
  const nodeId = String(event.node_id);
  const next: NodeResult = {
    id: nodeId,
    node_id: nodeId,
    node_type: "unknown",
    node_label: String(event.node_label || nodeId),
    status: (event.status as string | undefined) ?? "completed",
    output: (event.output as string | null | undefined) ?? null,
    evaluation_scores: (event.evaluation_scores as Record<string, unknown> | null) ?? null,
    guardrail_status: (event.guardrail_status as string | null) ?? null,
    latency_ms: (event.latency_ms as number | null) ?? null,
  };
  const without = existing.filter((item) => item.node_id !== nodeId);
  return [...without, next];
}

const EMPTY_LLM_CALLS: LlmCall[] = [];
const LIVE_STATUSES = new Set(["pending", "running", "awaiting_approval"]);
const SUBMIT_FEEDBACK_KEY = ["submit-run-feedback"] as const;
type FeedbackSubmission = Parameters<typeof api.submitFeedback>[0];

function formatDuration(start?: string | null, end?: string | null) {
  if (!start || !end) return "—";
  const durationMs = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(durationMs) || durationMs < 0) return "—";
  return formatDurationMs(durationMs);
}

/** Total execution attempts. `trace_attempts` is a bounded window, so prefer the
 *  persisted running count and fall back to the window length for older runs. */
function traceAttemptCount(metrics?: Record<string, unknown> | null): number {
  const total = metrics?.trace_attempt_count;
  if (typeof total === "number") return total;
  const window = metrics?.trace_attempts;
  return Array.isArray(window) ? window.length : 0;
}

const REVIEW_STATUS_LABELS: Record<AnnotationTask["status"], string> = {
  pending: "Queued for review",
  labeled: "Reviewed",
  skipped: "Review skipped",
};

export function RunDetailView({ runId }: { runId: string }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  // The run lives in the React Query cache, not local state: the stream and
  // approval handlers patch the cached entry, so every consumer of
  // queryKeys.run(runId) sees live updates and retry/refetch is shared.
  const runQuery = useQuery({
    queryKey: queryKeys.run(runId),
    queryFn: ({ signal }) => api.getRun(runId, { signal }),
    // SQLite persists decisions without sending them to already-attached streams.
    refetchInterval: (query) => query.state.data?.status === "awaiting_approval" ? 2000 : false,
    refetchIntervalInBackground: true,
  });
  const run = runQuery.data ?? null;
  const loading = runQuery.isPending;
  // Keep showing a loaded run if a background refetch fails; only a run we
  // never managed to load falls through to the error state.
  const loadError = run ? null : runQuery.error;
  const { refetch: refetchRun } = runQuery;
  const refreshRun = useCallback((id: string, withAuxiliary = false) => {
    const keys = withAuxiliary
      ? [queryKeys.run(id), queryKeys.runTimeline(id), queryKeys.runTrace(id), queryKeys.runLlmCalls(id)]
      : [queryKeys.run(id)];
    return Promise.all(keys.map((queryKey) =>
      queryClient.invalidateQueries({ queryKey, exact: true })
    ));
  }, [queryClient]);
  // Tracing config is optional decoration (trace link base URL); it must never
  // block or fail the run view.
  const tracingQuery = useQuery({
    queryKey: queryKeys.tracingConfig,
    queryFn: () => api.getTracingConfig(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const traceUiBase = tracingQuery.data?.ui_base_url ?? null;
  // GET /api/runs/{id} carries no workflow name, so title by short id +
  // status — enough to tell several open run tabs apart.
  useDocumentTitle(
    run ? `Run ${run.id.slice(0, 8)} · ${runStatusLabel(run.status)}` : null
  );
  const runRatingKey = queryKeys.runRating(runId);
  const runRatingQuery = useQuery({
    queryKey: runRatingKey,
    queryFn: async ({ signal }) => {
      const feedback = await api.listRunFeedback(runId, { signal });
      // The API lists newest first. Node feedback does not rate the run.
      return feedback.find((entry) => entry.node_id === null)?.rating ?? null;
    },
    enabled: Boolean(run),
    staleTime: 0,
  });
  const feedbackMutation = useMutation({
    mutationKey: SUBMIT_FEEDBACK_KEY,
    mutationFn: api.submitFeedback,
    onSuccess: async (result, { run_id, rating }) => {
      const queryKey = queryKeys.runRating(run_id);
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, rating);
      if (result.annotation) {
        void queryClient.invalidateQueries({ queryKey: ["annotation-queue"] });
      }
    },
    onError: (_, { run_id }) =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.runRating(run_id),
        exact: true,
        refetchType: "all",
      }),
  });
  const pendingFeedback = useMutationState({
    filters: { mutationKey: SUBMIT_FEEDBACK_KEY, exact: true, status: "pending" },
    select: (mutation) => mutation.state.variables as FeedbackSubmission,
  }).find((submission) => submission.run_id === runId);
  const feedbackGiven = runRatingQuery.data ?? pendingFeedback?.rating ?? null;
  const feedbackDisabled = !runRatingQuery.isSuccess || runRatingQuery.isFetching ||
    feedbackGiven !== null;
  const feedbackLoadFailed = runRatingQuery.isError || (runRatingQuery.isPending && runRatingQuery.isFetched);
  const [selectedDataset, setSelectedDataset] = useState("");
  const [copiedDataset, setCopiedDataset] = useState("");
  const [addingRun, setAddingRun] = useState(false);
  const [queueingReview, setQueueingReview] = useState(false);
  // Enqueue is deduped per run whatever the task status, so any existing task
  // means the run has already been sent to review.
  const reviewTaskQuery = useQuery<AnnotationTask | null>({
    queryKey: queryKeys.runReviewTask(runId),
    queryFn: async ({ signal }) =>
      (await api.listAnnotationQueue({ run_id: runId, limit: 1 }, { signal })).items[0] ?? null,
    enabled: Boolean(run),
    staleTime: 0,
  });
  const reviewStatus = reviewTaskQuery.data?.status;
  const canQueueForReview = !queueingReview && reviewTaskQuery.data === null &&
    reviewTaskQuery.isSuccess && !reviewTaskQuery.isFetching;
  const reviewStatusLoadFailed = reviewTaskQuery.data == null &&
    (reviewTaskQuery.isError || (reviewTaskQuery.isPending && reviewTaskQuery.isFetched));
  useEffect(() => {
    setSelectedDataset("");
    setCopiedDataset("");
  }, [runId]);
  // In-flight approval decision — gates BOTH buttons so a double-click (or an
  // Approve-then-Reject) can't race two contradictory decisions on the gate.
  const [decisionInFlight, setDeciding] = useState<{ runId: string; action: "approve" | "reject" } | null>(null);
  const deciding = decisionInFlight?.runId === runId ? decisionInFlight.action : null;
  // #27: durable seq survives streamEpoch remounts so a flap resumes instead
  // of replaying the whole run from seq 0.
  const lastStreamSeq = useRef<string | null>(null);
  const resolvedApprovals = useRef({ runId, ids: new Set<string>() });
  // A client navigation reuses this component. Seq and decided-approval ids
  // from the previous run must not resume or suppress the next one.
  useEffect(() => {
    lastStreamSeq.current = null;
    resolvedApprovals.current = { runId, ids: new Set() };
    setDeciding(null);
  }, [runId]);
  const reconcileDecision = useCallback((id: string, approvalId: string, approved?: boolean) => {
    if (resolvedApprovals.current.runId === id) resolvedApprovals.current.ids.add(approvalId);
    if (approved === undefined) return;
    queryClient.setQueryData<WorkflowRun>(queryKeys.run(id), (current) => {
      const pending = current?.metrics_json?.pending_approval as PendingApprovalMetadata | undefined;
      if (!current || !LIVE_STATUSES.has(current.status) || pending?.approval_id !== approvalId) return current;
      return {
        ...current,
        status: approved ? "running" : "failed",
        metrics_json: { ...current.metrics_json, pending_approval: undefined },
      };
    });
  }, [queryClient]);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const prevStatusRef = useRef<string | null>(null);

  useEffect(() => {
    if (!run?.status) return;
    if (prevStatusRef.current && prevStatusRef.current !== run.status) {
      setStatusAnnouncement(`Run status: ${runStatusLabel(run.status)}`);
    }
    prevStatusRef.current = run.status;
  }, [run?.status]);

  // LLM calls are persisted at finalization; fetch once the run leaves the
  // live states. A failure degrades to an empty list, as before.
  const llmCallsReady = Boolean(run?.status) && !["pending", "running"].includes(run?.status ?? "");
  const llmCallsQuery = useQuery({
    queryKey: queryKeys.runLlmCalls(runId),
    queryFn: () => api.getRunLlmCalls(runId),
    enabled: llmCallsReady,
    retry: 1,
  });
  const llmCalls: LlmCall[] = llmCallsQuery.data ?? EMPTY_LLM_CALLS;
  const { refetch: refetchLlmCalls } = llmCallsQuery;

  // Real span geometry for the true waterfall. Fetched once the run has
  // loaded; refetched when a live run settles into a terminal status so the
  // axis reflects final offsets/durations.
  const runStatus = run?.status;
  const timelineQuery = useQuery({
    queryKey: queryKeys.runTimeline(runId),
    queryFn: () => api.getRunTimeline(runId),
    enabled: Boolean(run),
    retry: 1,
    staleTime: 30_000,
  });
  // Nested trace tree (node → llm_call / tool_call) for the agent-step
  // drill-down; only meaningful once the run is terminal (spans are persisted
  // at finalization), so it is gated on a non-live run.
  const traceQuery = useQuery({
    queryKey: queryKeys.runTrace(runId),
    queryFn: () => api.getRunTrace(runId),
    enabled: Boolean(run),
    retry: 1,
    staleTime: 30_000,
  });
  const workflowId = run?.workflow_id || "";
  const datasetsQuery = useQuery({
    queryKey: queryKeys.datasets(workflowId),
    queryFn: () => api.listDatasets(workflowId),
    enabled: Boolean(workflowId),
  });
  const refreshDataset = (id: string) => {
    setCopiedDataset(id);
    void queryClient.invalidateQueries({ queryKey: queryKeys.datasets(workflowId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.dataset(id) });
  };
  const { refetch: refetchTimeline } = timelineQuery;
  const { refetch: refetchTrace } = traceQuery;
  useEffect(() => {
    if (!runStatus) return;
    if (["completed", "failed", "cancelled"].includes(runStatus)) {
      refetchTimeline({ cancelRefetch: false });
      refetchTrace({ cancelRefetch: false });
      refetchLlmCalls({ cancelRefetch: false });
    }
  }, [runStatus, refetchTimeline, refetchTrace, refetchLlmCalls]);
  const workflowQuery = useQuery({
    queryKey: queryKeys.workflow(workflowId),
    queryFn: () => api.getWorkflow(workflowId),
    enabled: Boolean(workflowId),
  });
  const [openingRepair, setOpeningRepair] = useState(false);
  const [repairError, setRepairError] = useState<string | null>(null);

  const applyStreamEvent = useCallback((event: Record<string, unknown>) => {
    const queryKey = queryKeys.run(runId);
    if (event.type === "approval_required" || event.type === "approval_escalated") {
      // The park may be from replay; only GET knows which gate is pending now.
      if (typeof event.approval_id !== "string" || !resolvedApprovals.current.ids.has(event.approval_id)) {
        void refreshRun(runId);
      }
    } else if (event.type === "approval_decision") {
      if (typeof event.approval_id !== "string" || typeof event.approved !== "boolean") return;
      reconcileDecision(runId, event.approval_id, event.approved);
      void refreshRun(runId, !event.approved);
    } else if (event.type === "node_started" || event.type === "node_completed") {
      if (event.type === "node_completed") {
        queryClient.setQueryData<WorkflowRun>(queryKey, (current) => current && ({
          ...current,
          node_results: mergeNodeResult(current.node_results || [], event),
        }));
      }
      if (queryClient.getQueryData<WorkflowRun>(queryKey)?.status === "awaiting_approval") {
        void refreshRun(runId);
      }
    } else if (event.type === "run_started" && typeof event.trace_id === "string") {
      queryClient.setQueryData<WorkflowRun>(queryKey, (current) => current && ({
        ...current,
        metrics_json: { ...current.metrics_json, trace_id: event.trace_id },
      }));
    }
  }, [queryClient, reconcileDecision, refreshRun, runId]);

  const canStream = !!run && LIVE_STATUSES.has(run.status);
  const [streamEpoch, setStreamEpoch] = useState(0);
  // Debounce reconnect toasts — while the backend is unreachable the stream
  // loops every ~3s; surface the warning at most once per 30s.
  const lastDisconnectToastAt = useRef(0);

  useEffect(() => {
    if (!canStream) return;

    let streamEnded = false;
    let disposed = false;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    const reconcileStreamEnd = async () => {
      await refreshRun(runId, true);
      if (disposed) return;
      const state = queryClient.getQueryState<WorkflowRun>(queryKeys.run(runId));
      if (!state?.data || !LIVE_STATUSES.has(state.data.status)) return;
      // The stream can close before a recoverable GET failure or between run attempts.
      recoveryTimer = setTimeout(() => {
        if (state.status === "error") void reconcileStreamEnd();
        else setStreamEpoch((n) => n + 1);
      }, 2000);
    };
    const stream = api.streamRun(
      runId,
      (event) => {
        if (event.type === "stream_end" || event.type === "run_completed" ||
            event.type === "run_failed" || event.type === "run_cancelled") {
          if (streamEnded) return;
          streamEnded = true;
          lastStreamSeq.current = stream.getLastEventId();
          stream.close();
          void reconcileStreamEnd();
          return;
        }
        applyStreamEvent(event);
      },
      () => {
        if (streamEnded) return;
        lastStreamSeq.current = stream.getLastEventId();
        setStreamEpoch((n) => n + 1);
        const now = Date.now();
        if (now - lastDisconnectToastAt.current >= 30_000) {
          lastDisconnectToastAt.current = now;
          toast.error("Lost connection to run stream");
        }
      },
      { initialAfterSeq: lastStreamSeq.current }
    );

    return () => {
      disposed = true;
      clearTimeout(recoveryTimer);
      lastStreamSeq.current = stream.getLastEventId();
      stream.close();
    };
  }, [runId, canStream, applyStreamEvent, queryClient, refreshRun, streamEpoch]);

  if (loading) {
    return <RunDetailSkeleton />;
  }

  const isNotFound = loadError instanceof ApiRequestError && loadError.status === 404;
  if (loadError && !isNotFound) {
    return (
      <div className="page-container">
        <ApiConnectionState
          title="Run request failed"
          description="Run details could not be loaded. Check the API target, then retry."
          error={loadError}
          onRetry={() => void refetchRun()}
        />
      </div>
    );
  }

  if (!run) {
    return (
      <div className="page-container">
        <EmptyState
          icon={Activity}
          title="Run not found"
          description="This run may have been deleted or you may not have access."
          action={
            <Button asChild variant="outline">
              <Link href="/">Back to workflows</Link>
            </Button>
          }
        />
      </div>
    );
  }

  const guardrailEvents =
    (run.metrics_json?.guardrail_events as Array<{
      node_id: string;
      node_label?: string;
      status: string;
      message?: string;
    }>) || [];
  const hasGuardrails =
    guardrailEvents.length > 0 ||
    ((run.metrics_json?.failed_guardrails as string[] | undefined)?.length ?? 0) > 0;
  const evalPassed = run.metrics_json?.eval_passed;
  const metrics = run.metrics_json || {};
  const nodeResults = run.node_results || [];
  const duration = formatDuration(run.started_at, run.completed_at);
  const createdRel = formatRelativeTime(run.created_at);
  const completedRel = run.completed_at
    ? formatRelativeTime(run.completed_at)
    : null;
  const evalAggregate =
    typeof metrics.eval_aggregate === "number" ? metrics.eval_aggregate : null;
  const failedGuardrails = (metrics.failed_guardrails as string[] | undefined) || [];
  const resultCount = nodeResults.length;
  // metrics_json is untyped API JSON; name the pending-approval shape once.
  const pendingApproval = run.metrics_json?.pending_approval as
    | PendingApprovalMetadata
    | undefined;

  const submitFeedback = async (rating: 1 | -1) => {
    if (feedbackDisabled) return;
    try {
      const result = await feedbackMutation.mutateAsync({
        run_id: run.id,
        rating,
        ...(rating === -1 && selectedDataset ? { dataset_id: selectedDataset } : {}),
      });
      if (result.dataset) {
        refreshDataset(result.dataset.dataset_id);
        toast.success(`Feedback recorded · ${result.dataset.added ? "added to" : "already in"} ${result.dataset.dataset_name}`);
      } else toast.success("Feedback recorded");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to record feedback");
    }
  };

  const queueForReview = async () => {
    if (!canQueueForReview) return;
    setQueueingReview(true);
    try {
      const result = await api.enqueueAnnotation({ run_id: run.id });
      if ("task" in result) queryClient.setQueryData(queryKeys.runReviewTask(run.id), result.task);
      void queryClient.invalidateQueries({ queryKey: ["annotation-queue"] });
      toast.success("created" in result && result.created ? "Run queued for review" : "Run already in review queue");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to queue run for review");
    } finally {
      setQueueingReview(false);
    }
  };


  const addViewedRun = async () => {
    if (addingRun) return;
    setAddingRun(true);
    try {
      const datasetId = selectedDataset || (datasetsQuery.data || []).find((dataset) => dataset.name === "Run examples")?.id || (await api.createDataset(workflowId, "Run examples")).id;
      setSelectedDataset(datasetId);
      const result = await api.addRunToDataset(datasetId, run.id);
      refreshDataset(datasetId);
      toast.success(result.added ? "Run added to dataset" : "Run already in dataset");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to add run");
    } finally {
      setAddingRun(false);
    }
  };

  const decide = async (approved: boolean) => {
    if (deciding || !pendingApproval?.approval_id) return;
    const targetRunId = run.id;
    const submission = { runId: targetRunId, action: approved ? "approve" : "reject" } as const;
    setDeciding(submission);
    const decidedId = pendingApproval.approval_id;
    try {
      await api.approveRun(targetRunId, {
        approval_id: decidedId,
        approved,
        ...(approved ? {} : { comment: "Rejected by reviewer" }),
      });
      reconcileDecision(targetRunId, decidedId, approved);
      await refreshRun(targetRunId, !approved);
      if (approved) toast.success("Approval sent");
      else toast.message("Run rejected");
    } catch (error) {
      if (error instanceof ApiRequestError && (error.status === 400 || error.status === 409)) {
        reconcileDecision(targetRunId, decidedId);
        await refreshRun(targetRunId, true);
        toast.message("Approval already resolved");
      } else {
        toast.error(
          error instanceof Error ? error.message : approved ? "Approval failed" : "Rejection failed"
        );
      }
    } finally {
      setDeciding((current) => current === submission ? null : current);
    }
  };
  const repairEligible = isTerminalRunStatus(run.status) && Boolean(workflowId && run.workflow_version_id && workflowQuery.data?.draft_version?.id);
  const repairDisabled =
    !repairEligible || openingRepair || workflowQuery.isPending || workflowQuery.isError;

  const openRepair = async () => {
    if (repairDisabled || !workflowId || !workflowQuery.data?.draft_version?.id) return;
    setOpeningRepair(true);
    setRepairError(null);
    try {
      // Compare against the workflow's current draft identity, not the
      // immutable version that produced the historical run.
      const result = await repairApi.open({
        source_run_id: run.id,
        base_version_id: workflowQuery.data.draft_version.id,
        expected_draft_revision: workflowQuery.data?.draft_revision ?? 0,
      });
      const opened = await repairApi.get(result.data.id);
      if (opened.data.base_stale && opened.data.capabilities.rebase) {
        const rebased = await repairApi.rebase(result.data.id, opened.data, opened.etag || `"repair:${opened.data.id}:${opened.data.revision}"`);
        if (rebased.data.base_stale) {
          throw new Error("The saved draft changed again while rebasing. Refresh the run and retry.");
        }
      }
      router.push(`/workflows/${workflowId}/repairs/${opened.data.id}`);
    } catch (error) {
      setRepairError(error instanceof Error ? error.message : "Failed to open a repair workspace");
      setOpeningRepair(false);
    }
  };

  const hasSidePanel =
    run.status === "failed" || evalAggregate != null || hasGuardrails;

  return (
    <Page>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {statusAnnouncement || `Run status: ${runStatusLabel(run.status)}`}
      </p>
      <PageHeader
        title="Run details"
        description={<span className="font-mono text-xs text-muted">{run.id}</span>}
        breadcrumb={
          <Breadcrumbs
            items={[
              { label: "Observability", href: "/observability" },
              { label: "Run" },
            ]}
          />
        }
        actions={
          <>
            <Badge variant={runStatusVariant(run.status)}>{runStatusLabel(run.status)}</Badge>
            {typeof run.metrics_json?.trace_id === "string" && (
              <TraceIdBadge
                traceId={run.metrics_json.trace_id}
                uiBaseUrl={traceUiBase}
              />
            )}
            {traceAttemptCount(run.metrics_json) > 1 && (
              <Badge
                variant="outline"
                title="Each resume is a separate, linked trace"
              >
                {traceAttemptCount(run.metrics_json)} execution attempts
              </Badge>
            )}
            {isTerminalRunStatus(run.status) && (
              <Button
                variant="outline"
                disabled={repairDisabled}
                title={!repairEligible ? "The run's workflow and observed version are required to open a repair." : undefined}
                onClick={() => void openRepair()}
              >
                <Wrench className="h-4 w-4" />
                {openingRepair ? "Opening repair…" : "Fix this run"}
              </Button>
            )}
            <Button
              variant="outline"
              onClick={async () => {
                try {
                  const blob = await api.exportRun(runId);
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `run-${runId}.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                  toast.success("Run exported");
                } catch {
                  toast.error("Export failed");
                }
              }}
            >
              <Download className="h-4 w-4" />
              Export
            </Button>
          </>
        }
      />
      {repairError && (
        <Alert variant="destructive" title="Could not open run repair" description={repairError} />
      )}

      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <StatCard
            label="Status"
            value={runStatusLabel(run.status)}
            valueClassName="min-w-0 text-xl/7 font-semibold [overflow-wrap:anywhere]"
          />
          <StatCard label="Duration" value={duration} />
          <StatCard label="Nodes" value={String(metrics.node_count ?? resultCount)} />
          <StatCard
            label="Tokens"
            value={
              typeof metrics.total_tokens === "number" && metrics.total_tokens > 0
                ? metrics.total_tokens.toLocaleString()
                : "—"
            }
          />
          <StatCard
            label="Cost"
            value={formatCostUsd(metrics.total_cost_usd as number | undefined)}
          />
          {/* Aggregates may be 0..1 (normalized) or 1..5 (rubric scale). */}
          <StatCard
            label="Eval"
            value={
              evalAggregate == null
                ? "—"
                : evalAggregate <= 1
                  ? evalAggregate.toFixed(2)
                  : `${evalAggregate.toFixed(2)} / 5`
            }
          />
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border border-border bg-background/20 px-4 py-2.5 text-xs text-muted">
          <span className="font-mono">
            {completedRel !== null && completedRel === createdRel
              ? "created & completed"
              : "created"}{" "}
            <time dateTime={run.created_at} title={formatFullTimestamp(run.created_at)}>
              {createdRel}
            </time>
          </span>
          {run.completed_at && completedRel !== createdRel && (
            <span className="font-mono">
              completed{" "}
              <time dateTime={run.completed_at} title={formatFullTimestamp(run.completed_at)}>
                {completedRel}
              </time>
            </span>
          )}
          {typeof metrics.trace_id === "string" && (
            <span className="truncate font-mono">trace:{metrics.trace_id}</span>
          )}
          <span className="ml-auto flex items-center gap-2">
            <span className="text-2xs uppercase tracking-[0.06em] text-subtle">
              Rate this run
            </span>
            <SegmentedControl
              ariaLabel="Rate this run"
              value={feedbackGiven === 1 ? "up" : feedbackGiven === -1 ? "down" : null}
              onChange={(side) => void submitFeedback(side === "up" ? 1 : -1)}
              options={[
                { value: "up", label: "Good result", hideLabel: true, icon: ThumbsUp, disabled: feedbackDisabled },
                { value: "down", label: "Bad result", hideLabel: true, icon: ThumbsDown, disabled: feedbackDisabled },
              ]}
            />
            <Button
              variant="outline"
              size="sm"
              disabled={!canQueueForReview}
              onClick={() => void queueForReview()}
            >
              <ClipboardList className="h-4 w-4" />
              {reviewStatus ? REVIEW_STATUS_LABELS[reviewStatus] : "Queue for review"}
            </Button>
          </span>
        </div>
        {feedbackLoadFailed && (
          <InlineQueryError message="Couldn't load run rating" onRetry={() => void runRatingQuery.refetch()} />
        )}
        {reviewStatusLoadFailed && (
          <InlineQueryError
            message="Couldn't load review status"
            onRetry={() => void reviewTaskQuery.refetch({ cancelRefetch: false })}
          />
        )}
        <div className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={selectedDataset || "default"} onValueChange={(value) => { setSelectedDataset(value === "default" ? "" : value); setCopiedDataset(""); }}>
              <SelectTrigger
                size="sm"
                className="w-64 max-w-full [&>span[data-slot=select-value]]:block [&>span[data-slot=select-value]]:truncate"
                aria-label="Run dataset target"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-w-[calc(100vw-20px)]">
                <SelectItem value="default">Default dataset for this workflow</SelectItem>
                {(datasetsQuery.data || []).map((dataset) => (
                  <SelectItem key={dataset.id} value={dataset.id} className="[overflow-wrap:anywhere]">
                    {dataset.name} ({dataset.item_count})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" disabled={addingRun || !workflowId || !run.input_text.trim() || datasetsQuery.isError || datasetsQuery.isPending} onClick={() => void addViewedRun()}>
              {addingRun ? "Adding…" : "Add run to dataset"}
            </Button>
            {datasetsQuery.isError && <Button variant="outline" size="sm" onClick={() => void datasetsQuery.refetch()}>Retry datasets</Button>}
          </div>
          <p className="text-xs text-subtle">Add uses completed output as expected; failed runs stay unlabelled. Thumbs-down saves an unlabelled example to the selected dataset, or the workflow&apos;s Negative feedback dataset. Existing source runs and labels are retained, not copied twice.</p>
          {(copiedDataset || selectedDataset) && <DatasetExamples datasetId={copiedDataset || selectedDataset} />}
        </div>
      </div>

      {run.status === "awaiting_approval" && (
        <Alert
          variant="warning"
          title="Approval required"
          description={
            <>
              Node{" "}
              <span className="font-medium text-foreground">
                {String(pendingApproval?.node_id || "human_approval")}
              </span>{" "}
              is waiting for your decision.
              <ApprovalMetadata approval={pendingApproval} />
              {pendingApproval?.review && (
                <OutputBlock maxHeight="md" className="mt-2 w-full">
                  {String(pendingApproval.review)}
                </OutputBlock>
              )}
            </>
          }
          actions={
            <>
              <Button disabled={deciding !== null || !pendingApproval?.approval_id} onClick={() => decide(true)}>
                {deciding === "approve" ? "Approving…" : "Approve"}
              </Button>
              <Button variant="outline" disabled={deciding !== null || !pendingApproval?.approval_id} onClick={() => decide(false)}>
                {deciding === "reject" ? "Rejecting…" : "Reject"}
              </Button>
            </>
          }
        />
      )}

      {run.final_output && (
        <SectionCard
          title="Final output"
          actions={
            <Badge variant="outline">
              {run.final_output.length.toLocaleString()} chars
            </Badge>
          }
        >
          <OutputBlock copyValue={run.final_output} maxHeight="md">
            {run.final_output}
          </OutputBlock>
        </SectionCard>
      )}

      <div
        className={cn(
          "grid grid-cols-1 gap-5",
          hasSidePanel ? "lg:grid-cols-[minmax(0,1fr)_360px]" : "lg:grid-cols-1"
        )}
      >
        <div className="space-y-4">
          <TraceTimeline
            nodes={nodeResults}
            llmCalls={llmCalls}
            timeline={timelineQuery.data}
            trace={traceQuery.data}
            onRetrySteps={
              traceQuery.isLoadingError ? () => void refetchTrace() : undefined
            }
            runLive={["pending", "running", "awaiting_approval"].includes(run.status)}
            awaitingResults={
              resultCount === 0 && ["pending", "running"].includes(run.status)
            }
          />

          <SectionCard
            title="Input"
            description="Payload used for this run"
            actions={
              <Badge variant="outline">
                {run.input_text.length.toLocaleString()} chars
              </Badge>
            }
          >
            <OutputBlock maxHeight="md">{run.input_text}</OutputBlock>
          </SectionCard>

          {["completed", "failed", "cancelled"].includes(run.status) && <FixThisRun run={run} />}
        </div>

        {hasSidePanel && (
          <aside className="space-y-4">
            {run.status === "failed" && <ExplainFailureCallout runId={run.id} />}

            {evalAggregate != null && (
              <SectionCard
                title="Evaluation"
                actions={
                  <>
                    {evalPassed === true && <Badge variant="success">Threshold passed</Badge>}
                    {evalPassed === false && <Badge variant="destructive">Below threshold</Badge>}
                  </>
                }
              >
                <EvalScoresChart
                  scores={{
                    ...((metrics.eval_scores as EvalScores[] | undefined)?.[0] || {}),
                    aggregate_score: evalAggregate,
                  }}
                />
              </SectionCard>
            )}

            {hasGuardrails && (
              <SectionCard title="Guardrails">
                <GuardrailEventsPanel
                  events={guardrailEvents}
                  failedNodeIds={failedGuardrails}
                />
              </SectionCard>
            )}
          </aside>
        )}
      </div>
    </Page>
  );
}

/** Layout-accurate loading state: mirrors the header, stat grid, input card,
 *  and the span waterfall (left glyph column + staggered bars) so nothing
 *  reflows when the real data lands. Static under reduced motion via .skeleton. */
function RunDetailSkeleton() {
  // Staggered widths + offsets evoke a real waterfall without faking numbers.
  const bars = [
    { left: 0, width: 34 },
    { left: 30, width: 22 },
    { left: 30, width: 40 },
    { left: 66, width: 20 },
    { left: 82, width: 16 },
  ];
  return (
    <div className="page-container space-y-6" aria-busy="true" aria-label="Loading run…">
      {/* Header */}
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-2">
          <div className="skeleton h-7 w-40" />
          <div className="skeleton h-4 w-64" />
        </div>
        <div className="flex items-center gap-2">
          <div className="skeleton h-9 w-20" />
          <div className="skeleton h-9 w-24" />
        </div>
      </div>


      {/* Stat grid */}
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="dashboard-panel space-y-2 rounded-lg p-4">
              <div className="skeleton h-3 w-14" />
              <div className="skeleton h-5 w-20" />
            </div>
          ))}
        </div>
        <div className="flex gap-6 rounded-lg border border-border bg-background/20 px-4 py-2.5">
          <div className="skeleton h-3 w-28" />
          <div className="skeleton h-3 w-24" />
        </div>
      </div>

      {/* Body: only what every run has. Reserving optional sections (output,
          eval, guardrails) here would shift the loaded page just as much. */}
      <div className="space-y-4">
          {/* Waterfall */}
          <div className="dashboard-panel space-y-3 rounded-lg p-4">
            <div className="skeleton h-4 w-32" />
            {/* Axis tick row */}
            <div className="ml-10 flex justify-between">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="skeleton h-3 w-8" />
              ))}
            </div>
            {bars.map((bar, i) => (
              <div key={i} className="flex items-center gap-3">
                {/* Left glyph column */}
                <div className="flex w-7 shrink-0 justify-center">
                  <div className="skeleton h-7 w-7 rounded-full" />
                </div>
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="skeleton h-4 w-40 max-w-full" />
                  {/* Bar on the shared axis */}
                  <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-surface-input">
                    <div
                      className="skeleton absolute inset-y-0 rounded-full"
                      style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Input card */}
          <div className="dashboard-panel space-y-3 rounded-lg p-4">
            <div className="skeleton h-4 w-24" />
            <div className="skeleton h-16 w-full" />
          </div>
      </div>
    </div>
  );
}
