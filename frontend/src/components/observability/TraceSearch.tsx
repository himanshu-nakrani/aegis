"use client";

import Link from "next/link";
import { Fragment, useId, useState, type FormEvent, type MouseEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search, Waypoints } from "lucide-react";
import { SectionCard } from "@/components/ui/section-card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingState } from "@/components/ui/loading-state";
import { InlineQueryError } from "@/components/ui/inline-error";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatDurationMs } from "@/lib/format";
import { formatRelativeTime } from "@/lib/format-date";
import { runStatusLabel, runStatusVariant } from "@/lib/run-status";
import { queryKeys } from "@/lib/query-keys";
import { cn } from "@/lib/utils";
import { api, type TraceSearchFilters, type TraceSearchHit } from "@/lib/api";

const PAGE_SIZE = 50;

const KIND_OPTIONS = [
  "node",
  "agent_step",
  "tool_call",
  "llm_call",
  "guardrail",
  "eval",
];

const STATUS_OPTIONS = ["completed", "failed", "cancelled", "blocked", "warn"];

const NUMBER_FILTER_PAIRS = [
  [
    { name: "minLatency", param: "min_latency_ms", label: "Min latency", unit: "ms", placeholder: "min ms" },
    { name: "maxLatency", param: "max_latency_ms", label: "Max latency", unit: "ms", placeholder: "max ms" },
  ],
  [
    { name: "minTokens", param: "min_tokens", label: "Min tokens", unit: "", placeholder: "min tok" },
    { name: "maxTokens", param: "max_tokens", label: "Max tokens", unit: "", placeholder: "max tok" },
  ],
] as const;
const NUMBER_FILTERS = NUMBER_FILTER_PAIRS.flat();

type NumberFilterName = (typeof NUMBER_FILTER_PAIRS)[number][number]["name"];
type FilterErrors = Partial<Record<NumberFilterName, string>>;

interface DraftFilters {
  workflowId: string;
  source: string;
  kind: string;
  status: string;
  model: string;
  nodeId: string;
}

const EMPTY_DRAFT: DraftFilters = {
  workflowId: "all",
  source: "all",
  kind: "any",
  status: "any",
  model: "",
  nodeId: "",
};

function toApiFilters(draft: DraftFilters): TraceSearchFilters {
  return {
    workflow_id: draft.workflowId !== "all" ? draft.workflowId : undefined,
    source: (draft.source as TraceSearchFilters["source"]) || "all",
    kind: draft.kind !== "any" ? draft.kind : undefined,
    status: draft.status !== "any" ? draft.status : undefined,
    model: draft.model.trim() || undefined,
    node_id: draft.nodeId.trim() || undefined,
    limit: PAGE_SIZE,
  };
}

/** Stable string for the query key — order-independent. */
function filtersHash(filters: TraceSearchFilters): string {
  return JSON.stringify(
    Object.keys(filters)
      .sort()
      .map((k) => [k, (filters as Record<string, unknown>)[k]])
  );
}

function HitRow({ hit }: { hit: TraceSearchHit }) {
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-2xs uppercase tracking-wide text-subtle">
            {(hit.record === "llm_call" ? "llm" : hit.kind).replace(/_/g, " ")}
          </span>
          <p className="truncate text-sm font-medium text-foreground">{hit.name}</p>
          {hit.status && (
            <Badge variant={runStatusVariant(hit.status)}>
              {runStatusLabel(hit.status)}
            </Badge>
          )}
        </div>
        <p className="mt-0.5 truncate text-xs text-muted">
          {hit.workflow_name}
          {hit.node_id ? ` · ${hit.node_id}` : ""}
          {hit.model ? ` · ${hit.model}` : ""}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <span className="font-mono text-2xs text-subtle tabular-nums">
          {hit.latency_ms != null ? formatDurationMs(hit.latency_ms) : "—"}
          {hit.total_tokens != null ? ` · ${hit.total_tokens} tok` : ""}
        </span>
        <span className="hidden font-mono text-2xs text-subtle sm:inline">
          {hit.created_at ? formatRelativeTime(hit.created_at) : ""}
        </span>
        <Link
          href={`/runs/${hit.run_id}`}
          className="focus-ring text-xs font-medium text-foreground underline-offset-4 hover:underline"
        >
          Open trace
        </Link>
      </div>
    </li>
  );
}

export function TraceSearch() {
  const queryClient = useQueryClient();
  const errorIdPrefix = useId();
  const [draft, setDraft] = useState<DraftFilters>(EMPTY_DRAFT);
  const [errors, setErrors] = useState<FilterErrors>({});
  const [applied, setApplied] = useState<TraceSearchFilters | null>(null);
  const [offset, setOffset] = useState(0);

  const workflowsQuery = useQuery({
    queryKey: queryKeys.workflows,
    queryFn: api.listWorkflows,
  });

  const searchHash = applied ? filtersHash(applied) : "idle";

  const { data, isLoading, isError, refetch, isFetching, isPlaceholderData } = useQuery({
    queryKey: queryKeys.traceSearch(searchHash, offset),
    queryFn: () => api.searchObservabilitySpans({ ...applied, offset }),
    enabled: applied !== null,
    placeholderData: (prev, previousQuery) =>
      previousQuery?.queryKey[1] === searchHash ? prev : undefined,
  });

  const set = (patch: Partial<DraftFilters>) =>
    setDraft((cur) => ({ ...cur, ...patch }));

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isFetching) return;

    const next = toApiFilters(draft);
    const nextErrors: FilterErrors = {};
    for (const { name, param } of NUMBER_FILTERS) {
      const input = event.currentTarget.elements.namedItem(name);
      if (!(input instanceof HTMLInputElement)) continue;
      const value = input.valueAsNumber;
      if (
        input.validity.badInput ||
        (input.value !== "" && (!Number.isInteger(value) || value < 0))
      ) {
        nextErrors[name] = "enter a whole number of 0 or more.";
      } else if (input.value !== "") {
        if (Number.isSafeInteger(value)) next[param] = value;
        else nextErrors[name] = "use a smaller whole number.";
      }
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    // An explicit Search always shows fresh first-page results, even when the
    // filters (and so the query key) are unchanged or the page is cached.
    void queryClient.invalidateQueries({
      queryKey: queryKeys.traceSearch(filtersHash(next), 0),
      exact: true,
    });
    setOffset(0);
    setApplied(next);
  };

  const clear = (event: MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.form?.reset();
    setErrors({});
    setDraft(EMPTY_DRAFT);
    setApplied(null);
    setOffset(0);
  };

  const total = data?.total ?? 0;
  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + PAGE_SIZE, total);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;
  const prevDisabled = !canPrev || isFetching;
  const nextDisabled = !canNext || isFetching;
  const invalidFields = NUMBER_FILTERS.filter(({ name }) => errors[name]);
  const errorId = (name: NumberFilterName) => `${errorIdPrefix}-${name}-error`;

  return (
    <SectionCard
      title="Trace search"
      flush
      actions={
        <span className="font-mono text-2xs text-muted tabular-nums">
          {data ? `${total} hits` : ""}
        </span>
      }
    >
      {/* Filter bar */}
      <form
        noValidate
        onSubmit={submit}
        className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3"
      >
        <Select
          value={draft.workflowId}
          onValueChange={(v) => set({ workflowId: v })}
        >
          <SelectTrigger
            size="sm"
            className="w-44 max-w-full [&>span[data-slot=select-value]]:block [&>span[data-slot=select-value]]:truncate"
            aria-label="Workflow"
          >
            <SelectValue placeholder="All workflows" />
          </SelectTrigger>
          <SelectContent
            position="popper"
            align="start"
            className="w-max min-w-[min(var(--radix-select-trigger-width),var(--radix-select-content-available-width))] max-w-[min(28rem,var(--radix-select-content-available-width))] [&>[data-position=popper]]:min-w-0"
          >
            <SelectItem value="all">All workflows</SelectItem>
            {(workflowsQuery.data ?? []).map((wf) => (
              <SelectItem key={wf.id} value={wf.id} className="[overflow-wrap:anywhere]">
                {wf.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {workflowsQuery.isError && (
          <InlineQueryError
            message="Workflows could not be loaded."
            detail={workflowsQuery.error.message}
            onRetry={() => void workflowsQuery.refetch()}
          />
        )}

        <Select value={draft.source} onValueChange={(v) => set({ source: v })}>
          <SelectTrigger size="sm" className="w-32" aria-label="Record type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Spans + calls</SelectItem>
            <SelectItem value="spans">Spans only</SelectItem>
            <SelectItem value="llm_calls">LLM calls only</SelectItem>
          </SelectContent>
        </Select>

        <Select value={draft.kind} onValueChange={(v) => set({ kind: v })}>
          <SelectTrigger size="sm" className="w-32" aria-label="Span kind">
            <SelectValue placeholder="Any kind" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">Any kind</SelectItem>
            {KIND_OPTIONS.map((k) => (
              <SelectItem key={k} value={k}>
                {k}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={draft.status} onValueChange={(v) => set({ status: v })}>
          <SelectTrigger size="sm" className="w-32" aria-label="Status">
            <SelectValue placeholder="Any status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">Any status</SelectItem>
            {STATUS_OPTIONS.map((s) => (
              <SelectItem key={s} value={s}>
                {s}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Input
          size="sm"
          value={draft.model}
          onChange={(e) => set({ model: e.target.value })}
          placeholder="model…"
          aria-label="Model"
          className="w-36"
        />
        <Input
          size="sm"
          value={draft.nodeId}
          onChange={(e) => set({ nodeId: e.target.value })}
          placeholder="node id…"
          aria-label="Node id"
          className="w-28"
        />
        {NUMBER_FILTER_PAIRS.map((pair) => (
          <span key={pair[0].name} className="flex items-center gap-1">
            {pair.map(({ name, label, unit, placeholder }, index) => {
              const error = errors[name];
              return (
                <Fragment key={name}>
                  {index > 0 && (
                    <span className="text-muted" aria-hidden>
                      –
                    </span>
                  )}
                  <Input
                    size="sm"
                    type="number"
                    name={name}
                    min={0}
                    onInput={() => {
                      if (error) {
                        setErrors((current) => ({ ...current, [name]: undefined }));
                      }
                    }}
                    placeholder={placeholder}
                    aria-label={unit ? `${label} ${unit}` : label}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? errorId(name) : undefined}
                    className="w-20 aria-[invalid=true]:border-destructive"
                  />
                </Fragment>
              );
            })}
          </span>
        ))}

        {/* Action pinned to the bar's end so a wrapped row never strands the
            submit button mid-line, away from the filters it applies. */}
        <span className="ml-auto flex items-center gap-2">
          <Button
            type="submit"
            size="sm"
            disabled={isFetching}
            className="gap-1.5"
          >
            <Search className="h-3.5 w-3.5" aria-hidden />
            Search
          </Button>
          {applied && (
            <Button type="button" size="sm" variant="ghost" onClick={clear}>
              Clear
            </Button>
          )}
        </span>
        {invalidFields.length > 0 && (
          <div className="basis-full space-y-1">
            {invalidFields.map(({ name, label }) => (
              <p key={name} id={errorId(name)} role="alert" className="text-xs text-destructive">
                {label}: {errors[name]}
              </p>
            ))}
          </div>
        )}
      </form>

      {/* Results */}
      {!applied ? (
        <EmptyState
          compact
          icon={Waypoints}
          title="Search every span and model call"
          description="Filter by workflow, node, kind, status, latency, model, or tokens — across all runs, then open the run's trace."
        />
      ) : isLoading ? (
        <LoadingState variant="list" label="Searching traces…" />
      ) : isError ? (
        <div className="px-4 py-3">
          <InlineQueryError
            message="Trace search failed."
            onRetry={() => void refetch()}
          />
        </div>
      ) : (data?.items.length ?? 0) === 0 ? (
        <EmptyState
          compact
          icon={Search}
          title="No matching records"
          description="Loosen a filter — the search only covers recorded spans and model calls."
        />
      ) : (
        <>
          <ul
            className={cn(
              "divide-y divide-border",
              isFetching && "opacity-60 transition-opacity"
            )}
          >
            {data?.items.map((hit) => (
              <HitRow key={`${hit.record}:${hit.id}`} hit={hit} />
            ))}
          </ul>
          <div className="flex items-center justify-between border-t border-border px-4 py-2">
            <span aria-live="polite" className="font-mono text-2xs text-subtle tabular-nums">
              {isPlaceholderData ? "Loading page…" : `${pageStart}–${pageEnd} of ${total}`}
            </span>
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                tabIndex={canPrev ? undefined : -1}
                aria-disabled={prevDisabled || undefined}
                className="aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted"
                onClick={() => { if (!prevDisabled) setOffset((o) => Math.max(0, o - PAGE_SIZE)); }}
                aria-label="Previous page"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                tabIndex={canNext ? undefined : -1}
                aria-disabled={nextDisabled || undefined}
                className="aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted"
                onClick={() => { if (!nextDisabled) setOffset((o) => o + PAGE_SIZE); }}
                aria-label="Next page"
              >
                <ChevronRight className="h-3.5 w-3.5" aria-hidden />
              </Button>
            </div>
          </div>
        </>
      )}
    </SectionCard>
  );
}
