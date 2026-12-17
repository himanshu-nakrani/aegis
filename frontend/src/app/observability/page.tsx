"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isTerminalObservabilityEvent,
  useObservabilityStream,
  type ObservabilityStreamStatus,
} from "@/providers/ObservabilityStreamProvider";
import { Activity, ArrowRight, ChevronDown, Radio } from "lucide-react";
import { ApiConnectionState } from "@/components/ui/connection-state";
import { Alert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { LoadingState } from "@/components/ui/loading-state";
import { PageHeader } from "@/components/ui/page-header";
import { SectionCard } from "@/components/ui/section-card";
import { StatusDot } from "@/components/ui/status-dot";
import { Page } from "@/components/layout/Page";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { queryKeys } from "@/lib/query-keys";
import { runStatusTextClass, runStatusTone } from "@/lib/run-status";
import { formatRelativeTime } from "@/lib/format-date";
import { OpsStatRow } from "@/components/observability/OpsStatRow";
import { FailureClusters } from "@/components/observability/FailureClusters";
import { TraceInsights } from "@/components/observability/TraceInsights";
import { RunsTable, type RunFilter } from "@/components/observability/RunsTable";
import type { RecentRun } from "@/components/observability/run-row";

// View-gated dashboards: only the active tab renders, so split them out of the
// initial /observability bundle and show a card skeleton while the chunk loads.
const CostDashboard = dynamic(
  () => import("@/components/observability/CostDashboard").then((m) => m.CostDashboard),
  { loading: () => <LoadingState variant="card" /> }
);
const TrustDashboard = dynamic(
  () => import("@/components/observability/TrustDashboard").then((m) => m.TrustDashboard),
  { loading: () => <LoadingState variant="card" /> }
);
const SessionsView = dynamic(
  () => import("@/components/observability/SessionsView").then((m) => m.SessionsView),
  { loading: () => <LoadingState variant="card" /> }
);
const TraceSearch = dynamic(
  () => import("@/components/observability/TraceSearch").then((m) => m.TraceSearch),
  { loading: () => <LoadingState variant="card" /> }
);
const AnnotationQueue = dynamic(
  () => import("@/components/observability/AnnotationQueue").then((m) => m.AnnotationQueue),
  { loading: () => <LoadingState variant="card" /> }
);

type ObservabilitySummary = Awaited<ReturnType<typeof api.getObservabilitySummary>>;

type RunSearchResult =
  | { status: "success"; runs: RecentRun[]; hasMore: boolean }
  | { status: "error"; detail: string };

type RunSearchState = {
  request: { term: string; filter: RunFilter; immediate?: boolean };
  result?: RunSearchResult;
};

type RegressionAlert = {
  id: string;
  workflow_id: string;
  workflow_name: string;
  run_id: string;
  message: string;
  latest_score?: number;
  baseline_score?: number;
  delta?: number;
};

type AttentionItem = {
  id: string;
  kind: "regression" | "failed" | "blocked" | "eval_fail" | "awaiting";
  title: string;
  detail: string;
  runId?: string;
  workflowId?: string;
  meta?: string;
};

const RUN_LIFECYCLE_EVENTS = new Set([
  "run_started",
  "run_updated",
  "run_completed",
  "run_failed",
  "run_cancelled",
]);

// L21: terminal lifecycle events without an explicit status map to the run
// state they assert, so a status-less `run_completed` cannot keep the row
// showing `running`.
const EVENT_STATUS: Record<string, string> = {
  run_completed: "completed",
  run_failed: "failed",
  run_cancelled: "cancelled",
};

type ObservabilityView = "triage" | "trust" | "sessions" | "cost" | "traces" | "review";

const VIEW_IDS = new Set<string>(["triage", "trust", "sessions", "cost", "traces", "review"]);

function resolveView(value: string | null): ObservabilityView {
  return value && VIEW_IDS.has(value) ? (value as ObservabilityView) : "triage";
}

/** Each view answers a different question — the page header has to say which. */
const VIEW_COPY: Record<ObservabilityView, string> = {
  triage: "Monitor runs, investigate issues, and track performance.",
  trust: "Quality, safety, cost, and reliability SLOs over the recent run window.",
  sessions: "Multi-turn runs grouped by session.",
  cost: "Spend, tokens, and latency by workflow, node, and model.",
  traces: "Search every span and model call across all runs.",
  review: "Cluster repeated weak answers, then label queued runs into golden datasets.",
};

/** Stream badge copy. "Connecting" covers the handshake and short reconnects,
 *  so a fresh page load never claims the just-fetched snapshot is stale. */
const STREAM_BADGE: Record<ObservabilityStreamStatus, { label: string; title: string }> = {
  connecting: {
    label: "Connecting…",
    title: "Connecting to the live update stream.",
  },
  live: {
    label: "Live updates",
    title: "Live updates connected.",
  },
  offline: {
    label: "Updates offline",
    title: "Live updates are offline. This view shows the last loaded snapshot.",
  },
};

function patchRecentRun(
  summary: ObservabilitySummary,
  event: Record<string, unknown>
): ObservabilitySummary {
  const runId = String(event.run_id);
  const previous = summary.recent_runs.find((row) => row.run_id === runId);
  // Merge over the existing row so live events never clobber fields they
  // don't carry (latency_ms, guardrail counts, etc.).
  const nextRun = {
    ...previous,
    run_id: runId,
    workflow_id:
      (event.workflow_id as string | null | undefined) ??
      previous?.workflow_id ??
      null,
    workflow_name:
      (event.workflow_name as string | null | undefined) ??
      previous?.workflow_name ??
      null,
    // L21: a terminal event may arrive without `status`. The event type must
    // win over the previous row — otherwise a status-less `run_completed`
    // keeps the stale `running` status forever.
    status: String(
      event.status ||
        EVENT_STATUS[String(event.type)] ||
        previous?.status ||
        "running"
    ),
    created_at: String(
      event.created_at || previous?.created_at || new Date().toISOString()
    ),
    eval_aggregate:
      typeof event.eval_aggregate === "number"
        ? event.eval_aggregate
        : previous?.eval_aggregate ?? null,
    eval_passed:
      typeof event.eval_passed === "boolean"
        ? event.eval_passed
        : previous?.eval_passed ?? null,
    latency_ms:
      typeof event.latency_ms === "number"
        ? event.latency_ms
        : previous?.latency_ms ?? null,
    guardrail_blocked:
      typeof event.guardrail_blocked === "boolean"
        ? event.guardrail_blocked
        : previous?.guardrail_blocked ?? false,
    guardrail_warn_count:
      typeof event.guardrail_warn_count === "number"
        ? event.guardrail_warn_count
        : previous?.guardrail_warn_count ?? 0,
    guardrail_fail_count:
      typeof event.guardrail_fail_count === "number"
        ? event.guardrail_fail_count
        : previous?.guardrail_fail_count ?? 0,
    trace_id:
      typeof event.trace_id === "string"
        ? event.trace_id
        : previous?.trace_id ?? null,
  };

  const recentRuns = [
    nextRun,
    ...summary.recent_runs.filter((row) => row.run_id !== runId),
  ].slice(0, 20);

  const statusCounts = { ...summary.status_counts };
  if (previous && previous.status !== nextRun.status) {
    statusCounts[previous.status] = Math.max(0, (statusCounts[previous.status] || 0) - 1);
    statusCounts[nextRun.status] = (statusCounts[nextRun.status] || 0) + 1;
  } else if (!previous) {
    statusCounts[nextRun.status] = (statusCounts[nextRun.status] || 0) + 1;
  }

  const activeRuns =
    event.type === "run_started"
      ? summary.active_runs + (previous ? 0 : 1)
      : ["run_completed", "run_failed", "run_cancelled"].includes(String(event.type))
        ? Math.max(0, summary.active_runs - 1)
        : summary.active_runs;

  return {
    ...summary,
    recent_runs: recentRuns,
    status_counts: statusCounts,
    active_runs: activeRuns,
  };
}

function buildAttentionItems(
  regressions: RegressionAlert[],
  runs: RecentRun[]
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const seenRuns = new Set<string>();

  for (const alert of regressions) {
    const delta =
      alert.delta != null
        ? `${alert.delta > 0 ? "+" : ""}${alert.delta.toFixed(2)}`
        : alert.latest_score != null
          ? alert.latest_score.toFixed(2)
          : undefined;
    items.push({
      id: `reg-${alert.id}`,
      kind: "regression",
      title: `Eval regression · ${alert.workflow_name}`,
      detail: alert.message,
      runId: alert.run_id || undefined,
      workflowId: alert.workflow_id || undefined,
      meta: delta,
    });
    if (alert.run_id) seenRuns.add(alert.run_id);
  }

  for (const run of runs) {
    if (seenRuns.has(run.run_id)) continue;

    if (run.status === "awaiting_approval") {
      items.push({
        id: `await-${run.run_id}`,
        kind: "awaiting",
        title: run.workflow_name || "Workflow",
        detail: "Awaiting human approval",
        runId: run.run_id,
        workflowId: run.workflow_id ?? undefined,
        meta: formatRelativeTime(run.created_at),
      });
      seenRuns.add(run.run_id);
      continue;
    }

    if (run.guardrail_blocked) {
      items.push({
        id: `block-${run.run_id}`,
        kind: "blocked",
        title: run.workflow_name || "Workflow",
        detail: "Blocked by guardrail",
        runId: run.run_id,
        workflowId: run.workflow_id ?? undefined,
        meta: formatRelativeTime(run.created_at),
      });
      seenRuns.add(run.run_id);
      continue;
    }

    if (run.status === "failed" || run.status === "cancelled") {
      items.push({
        id: `fail-${run.run_id}`,
        kind: "failed",
        title: run.workflow_name || "Workflow",
        detail: run.status === "cancelled" ? "Cancelled" : "Failed",
        runId: run.run_id,
        workflowId: run.workflow_id ?? undefined,
        meta: formatRelativeTime(run.created_at),
      });
      seenRuns.add(run.run_id);
      continue;
    }

    if (run.eval_passed === false) {
      items.push({
        id: `eval-${run.run_id}`,
        kind: "eval_fail",
        title: run.workflow_name || "Workflow",
        detail: "Eval below threshold",
        runId: run.run_id,
        workflowId: run.workflow_id ?? undefined,
        meta:
          run.eval_aggregate != null
            ? run.eval_aggregate.toFixed(2)
            : formatRelativeTime(run.created_at),
      });
      seenRuns.add(run.run_id);
    }
  }

  return items.slice(0, 12);
}

function kindLabel(kind: AttentionItem["kind"]): string {
  switch (kind) {
    case "regression":
      return "regression";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    case "eval_fail":
      return "eval";
    case "awaiting":
      return "approval";
  }
}

/** Attention kinds map onto canonical run statuses so their hue comes from the
 *  one status→tone table instead of a local copy. */
const KIND_STATUS: Record<AttentionItem["kind"], string> = {
  regression: "warned",
  eval_fail: "warned",
  failed: "failed",
  blocked: "failed",
  awaiting: "awaiting_approval",
};

function kindClass(kind: AttentionItem["kind"]): string {
  return runStatusTextClass(KIND_STATUS[kind]);
}

function FailureAnalysis() {
  const [open, setOpen] = useState(false);
  const { data: errors, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.observabilityErrors,
    queryFn: api.getObservabilityErrors,
    enabled: open,
    refetchInterval: 60_000,
  });

  return (
    <details className="group border-t border-border pt-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-3 py-2 text-sm text-muted transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
        Failure analysis<ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" aria-hidden />
      </summary>
      <div className="pt-4">
        <FailureClusters
          clusters={errors?.clusters ?? []}
          failedRunsScanned={errors?.failed_runs_scanned ?? 0}
          loading={!open || isLoading}
          error={isError}
          onRetry={() => {
            void refetch();
          }}
        />
      </div>
    </details>
  );
}

function ObservabilityContent() {
  const searchParams = useSearchParams();
  const view = resolveView(searchParams.get("view"));
  const { status: streamStatus, subscribe } = useObservabilityStream();
  const queryClient = useQueryClient();
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [regressionAlerts, setRegressionAlerts] = useState<RegressionAlert[]>([]);
  const viewStripRef = useRef<HTMLDivElement>(null);
  const [streamFilter, setStreamFilter] = useState<RunFilter>("all");
  const [runSearch, setRunSearch] = useState("");
  const [searchState, setSearchState] = useState<RunSearchState | null>(null);
  const searchRequest = searchState?.request;
  const searchResult = searchState?.result;

  function changeRunSearch(value: string) {
    setRunSearch(value);
    const term = value.trim();
    setSearchState((current) =>
      !term
        ? null
        : current?.request.term === term && current.request.filter === streamFilter
          ? current
          : { request: { term, filter: streamFilter } }
    );
  }

  function changeStreamFilter(next: RunFilter) {
    if (next === streamFilter) return;
    setStreamFilter(next);
    const term = runSearch.trim();
    if (term) {
      setSearchState({ request: { term, filter: next, immediate: true } });
    }
  }

  useEffect(() => {
    const strip = viewStripRef.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;

    const selected = strip.querySelector('button[aria-pressed="true"]');
    if (!selected) return;

    const viewport = strip.getBoundingClientRect();
    const button = selected.getBoundingClientRect();
    const offset = button.left < viewport.left
      ? button.left - viewport.left
      : Math.max(0, button.right - viewport.right);
    if (offset) strip.scrollBy({ left: offset, behavior: "instant" });
  }, [view]);

  const selectView = useCallback((next: ObservabilityView) => {
    const url = new URL(window.location.href);
    if (resolveView(url.searchParams.get("view")) === next) return;
    url.searchParams.set("view", next);
    window.history.pushState(null, "", url);
  }, []);

  useEffect(() => {
    if (!searchRequest) return;
    const controller = new AbortController();
    const finishSearch = (result: RunSearchResult) => {
      if (controller.signal.aborted) return;
      setSearchState((current) =>
        current?.request === searchRequest ? { request: searchRequest, result } : current
      );
    };
    const runFetch = () => {
      api
        .searchObservabilityRuns(searchRequest.term, {
          filter: searchRequest.filter,
          signal: controller.signal,
        })
        .then((data) => {
          finishSearch({
            status: "success",
            runs: data.recent_runs as unknown as RecentRun[],
            hasMore: Boolean(data.has_more),
          });
        })
        .catch((err: unknown) => {
          finishSearch({ status: "error", detail: err instanceof Error ? err.message : "Search failed" });
        });
    };
    if (searchRequest.immediate) {
      runFetch();
      return () => controller.abort();
    }
    const timer = window.setTimeout(runFetch, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchRequest]);

  const {
    data: summary,
    isLoading: loading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.observabilitySummary,
    queryFn: api.getObservabilitySummary,
    enabled: view === "triage",
  });

  const { data: costs } = useQuery({
    queryKey: queryKeys.observabilityCosts,
    queryFn: api.getObservabilityCosts,
    enabled: view === "triage",
    refetchInterval: 60_000,
  });

  const refreshSummary = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.observabilitySummary,
    });
  }, [queryClient]);

  useEffect(() => {
    return () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, []);

  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "heartbeat") return;

      // Backend backpressure signals: `events_dropped` means our subscriber
      // queue overflowed and increments were lost; `stream_end` means the
      // server closed us as a slow consumer. Either way the incremental cache
      // is now untrustworthy — reconcile with an authoritative refetch. The
      // provider handles reconnecting the socket itself.
      if (event.type === "events_dropped" || event.type === "stream_end") {
        refreshSummary();
        return;
      }

      if (event.type === "eval_regression") {
        const regression = (event.regression || {}) as Record<string, unknown>;
        const runId = String(event.run_id || "");
        setRegressionAlerts((current) => {
          const next: RegressionAlert = {
            id: runId || `${event.workflow_id}-${Date.now()}`,
            workflow_id: String(event.workflow_id || ""),
            workflow_name: String(event.workflow_name || "Workflow"),
            run_id: runId,
            message: String(regression.message || "Eval score dropped below recent average"),
            latest_score:
              typeof regression.latest_score === "number" ? regression.latest_score : undefined,
            baseline_score:
              typeof regression.baseline_score === "number" ? regression.baseline_score : undefined,
            delta: typeof regression.delta === "number" ? regression.delta : undefined,
          };
          return [next, ...current.filter((row) => row.id !== next.id)].slice(0, 8);
        });
        refreshSummary();
        return;
      }

      // Only run-lifecycle events with a run_id should touch the run rows;
      // other events (e.g. events_dropped) have no run_id and would fabricate
      // ghost "undefined" rows.
      if (!RUN_LIFECYCLE_EVENTS.has(String(event.type)) || !event.run_id) return;

      const summaryKey = queryKeys.observabilitySummary;
      const needsReconciliation = queryClient.getQueryState(summaryKey)?.isInvalidated;
      queryClient.setQueryData<ObservabilitySummary | undefined>(
        summaryKey,
        (current) => (current ? patchRecentRun(current, event) : current)
      );
      // setQueryData clears invalidation, but a row patch cannot reconcile the summary totals.
      if (needsReconciliation) {
        void queryClient.invalidateQueries({ queryKey: summaryKey, refetchType: "none" });
      }
      if (!isTerminalObservabilityEvent(event.type)) return;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(refreshSummary, 500);
    });
  }, [subscribe, queryClient, refreshSummary]);

  const attentionItems = useMemo(
    () => buildAttentionItems(regressionAlerts, summary?.recent_runs ?? []),
    [regressionAlerts, summary?.recent_runs]
  );

  const hasCollectedTelemetry = summary
    ? summary.run_count > 0 || summary.recent_runs.length > 0 || summary.active_runs > 0
    : false;
  const runs = searchResult?.status === "success"
    ? searchResult.runs
    : searchRequest ? [] : summary?.recent_runs ?? [];

  const liveBadge = (
    <span role="status" title={STREAM_BADGE[streamStatus].title} className="inline-flex items-center gap-2 text-xs text-muted">
      <span className={cn("h-1.5 w-1.5 rounded-full", streamStatus === "live" ? "bg-success" : streamStatus === "offline" ? "bg-warning" : "bg-subtle")} aria-hidden />
      {STREAM_BADGE[streamStatus].label}
    </span>
  );
  const views: { value: ObservabilityView; label: string }[] = [
    { value: "triage", label: "Runs" },
    { value: "trust", label: "Quality" },
    { value: "sessions", label: "Sessions" },
    { value: "cost", label: "Cost & usage" },
    { value: "traces", label: "Traces" },
    { value: "review", label: "Review" },
  ];

  return (
    <Page>
      <PageHeader title="Observability" description={VIEW_COPY[view]} actions={liveBadge} />
      <div ref={viewStripRef} className="-mt-2 flex gap-6 overflow-x-auto border-b border-border scroll-thin" role="group" aria-label="Observability view">
        {views.map(({ value, label }) => (
          <button key={value} type="button" aria-pressed={view === value} onClick={() => selectView(value)} className={cn("focus-ring -mb-px shrink-0 border-b-2 px-0.5 pb-3 text-sm transition-colors", view === value ? "border-foreground font-medium text-foreground" : "border-transparent text-muted hover:text-foreground")}>
            {label}
          </button>
        ))}
      </div>
      {streamStatus === "offline" && (
        <Alert variant="warning" icon={Radio} title="Live updates disconnected" description="Showing the last loaded snapshot. Reload to reconnect." />
      )}
      {view === "cost" ? (
        <CostDashboard primaryCtaHref="/workflows/new" primaryCtaLabel="Create a workflow" />
      ) : view === "trust" ? (
        <TrustDashboard onOpenTriage={() => selectView("triage")} />
      ) : view === "sessions" ? (
        <SessionsView />
      ) : view === "traces" ? (
        <TraceSearch />
      ) : view === "review" ? (
        <div className="space-y-6"><TraceInsights /><AnnotationQueue /></div>
      ) : loading ? (
        <LoadingState variant="card" label="Loading observability…" />
      ) : isError ? (
        <ApiConnectionState
          description="Observability data could not be loaded. Check the API target, then retry."
          error={error}
          onRetry={() => {
            void refetch();
          }}
        />
      ) : !summary ? (
        <EmptyState
          icon={Activity}
          title="Couldn't load observability"
          description="Check your connection and try refreshing the page."
          action={
            <Button variant="outline" onClick={refreshSummary}>
              Retry
            </Button>
          }
        />
      ) : !hasCollectedTelemetry ? (
        <section className="flex min-h-[360px] flex-col items-start justify-center border-b border-border py-12 sm:px-6">
          <p className="text-xs font-medium text-subtle">Run history</p>
          <h2 className="mt-3 text-title font-semibold tracking-tight text-foreground">No runs recorded</h2>
          <p className="mt-3 max-w-md text-sm leading-6 text-muted">Run a workflow to see its execution trace, latency, and cost. Each run is recorded here automatically.</p>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Button asChild><Link href="/">Open workflows<ArrowRight className="h-4 w-4" /></Link></Button>
            <Button asChild variant="ghost" className="text-muted"><Link href="/templates">Browse templates</Link></Button>
          </div>
        </section>
      ) : (
        <>
          <OpsStatRow summary={summary} costs={costs} />
          {attentionItems.length > 0 && (
            <SectionCard title="Needs attention" flush actions={<span className="font-mono text-xs text-muted tabular-nums">{attentionItems.length}</span>}>
          <ul className="divide-y divide-border">
            {attentionItems.map((item) => (
              <li key={item.id}>
                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusDot tone={runStatusTone(KIND_STATUS[item.kind])} />
                      <span
                        className={cn(
                          "font-mono text-2xs uppercase tracking-wide",
                          kindClass(item.kind)
                        )}
                      >
                        {kindLabel(item.kind)}
                      </span>
                      <p className="truncate text-sm font-medium text-foreground">{item.title}</p>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted">{item.detail}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    {item.meta && (
                      <span className="font-mono text-2xs text-subtle">{item.meta}</span>
                    )}
                    {item.runId && (
                      <Link
                        href={`/runs/${item.runId}`}
                        className="focus-ring text-xs font-medium text-foreground underline-offset-4 hover:underline"
                      >
                        View run
                      </Link>
                    )}
                    {item.workflowId && (
                      <Link
                        href={`/workflows/${item.workflowId}`}
                        className="focus-ring text-xs text-muted underline-offset-4 hover:text-foreground hover:underline"
                      >
                        Workflow
                      </Link>
                    )}
                    {item.kind === "regression" && (
                      <button
                        type="button"
                        className="focus-ring text-xs text-subtle hover:text-muted"
                        onClick={() => {
                          const alertId = item.id.replace(/^reg-/, "");
                          setRegressionAlerts((cur) =>
                            cur.filter((a) => a.id !== alertId)
                          );
                        }}
                      >
                        Dismiss
                      </button>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
            </SectionCard>
          )}
          <RunsTable
            runs={runs}
            search={runSearch}
            onSearchChange={changeRunSearch}
            isSearchResults={searchResult?.status === "success"}
            searchHasMore={searchResult?.status === "success" && searchResult.hasMore}
            totalRunCount={summary.run_count}
            recentCount={summary.recent_runs.length}
            loading={Boolean(searchRequest && !searchResult)}
            searchError={searchRequest && searchResult?.status === "error" ? {
              detail: searchResult.detail,
              onRetry: () => setSearchState({ request: { term: searchRequest.term, filter: searchRequest.filter, immediate: true } }),
            } : undefined}
            filter={streamFilter}
            onFilterChange={changeStreamFilter}
          />
          <FailureAnalysis />
        </>
      )}
    </Page>
  );
}

export default function ObservabilityPage() {
  return (
    <Suspense fallback={
      <Page>
        <PageHeader title="Observability" />
        <LoadingState variant="card" label="Loading observability…" />
      </Page>
    }>
      <ObservabilityContent />
    </Suspense>
  );
}
