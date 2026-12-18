"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { ChevronRight, MessagesSquare } from "lucide-react";
import { SectionCard } from "@/components/ui/section-card";
import { InlineQueryError } from "@/components/ui/inline-error";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingState } from "@/components/ui/loading-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatRelativeTime } from "@/lib/format-date";
import { runStatusLabel, runStatusTextClass, runStatusVariant } from "@/lib/run-status";
import { queryKeys } from "@/lib/query-keys";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import type { RunSession } from "@/types/workflow";

const SESSION_RUN_PAGE_SIZE = 199;

/** Runs of one session, loaded lazily when the session is expanded. */
function SessionRuns({ session }: { session: RunSession }) {
  const sessionId = session.session_id;
  const counts = JSON.stringify([session.run_count, Object.entries(session.status_counts).sort()]);
  const previousCounts = useRef(counts);
  const runsQuery = useInfiniteQuery({
    queryKey: queryKeys.sessionRuns(sessionId),
    queryFn: ({ pageParam }) =>
      api.listRuns({ session_id: sessionId, limit: SESSION_RUN_PAGE_SIZE + 1, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _allPages, lastOffset) =>
      lastPage.length > SESSION_RUN_PAGE_SIZE ? lastOffset + SESSION_RUN_PAGE_SIZE : undefined,
  });
  const { fetchStatus, refetch } = runsQuery;
  const retryRuns = useMutation({
    mutationFn: () => refetch({ cancelRefetch: false, throwOnError: true }),
  });
  useEffect(() => {
    if (counts === previousCounts.current || fetchStatus !== "idle") return;
    previousCounts.current = counts;
    void refetch();
  }, [counts, fetchStatus, refetch]);
  const runs = runsQuery.data?.pages.flatMap((page) => page.slice(0, SESSION_RUN_PAGE_SIZE)) ?? [];

  if (runsQuery.isPending && !runsQuery.isFetched) {
    return <LoadingState variant="list" label="Loading runs…" />;
  }
  // A failed fetch must never read as "this session has no runs" — the row above
  // is displaying a non-zero run_count for the very session we couldn't load.
  if (runs.length === 0 && (runsQuery.isError || (runsQuery.isPending && runsQuery.isFetched))) {
    const retryState = retryRuns.isPending
      ? "retrying"
      : runsQuery.isError && retryRuns.error === runsQuery.error
        ? "failed"
        : "idle";
    return (
      <div className="border-t border-border px-3 py-2">
        <InlineQueryError
          message="Couldn't load runs for this session."
          onRetry={() => retryRuns.mutate()}
          retryState={retryState}
        />
      </div>
    );
  }
  if (runsQuery.isSuccess && runs.length === 0) return <p className="px-3 py-2 text-xs text-subtle">No runs.</p>;

  return (
    <div className="border-t border-border">
      <ul className="divide-y divide-border">
        {runs.map((run, index) => (
          <li key={run.id} className="flex items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-xs text-foreground">{run.input_text || "—"}</p>
              <p className="mt-0.5 font-mono text-2xs text-subtle">
                {run.created_at ? formatRelativeTime(run.created_at) : ""}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Badge variant={runStatusVariant(run.status)}>{runStatusLabel(run.status)}</Badge>
              <Link
                href={`/runs/${run.id}`}
                aria-label={`Open run ${index + 1} — ${runStatusLabel(run.status)}`}
                className="focus-ring text-xs font-medium text-foreground underline-offset-4 hover:underline"
              >
                Open
              </Link>
            </div>
          </li>
        ))}
      </ul>
      {runsQuery.isError && (
        <div className="px-3 py-2">
          <InlineQueryError
            message={
              runsQuery.isFetchNextPageError
                ? "Couldn't load more runs for this session."
                : "Couldn't refresh runs for this session."
            }
            onRetry={() => {
              if (runsQuery.isFetchNextPageError) void runsQuery.fetchNextPage();
              else void refetch();
            }}
          />
        </div>
      )}
      {runsQuery.hasNextPage && (
        <div className="flex justify-center border-t border-border px-3 py-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void runsQuery.fetchNextPage()}
            disabled={fetchStatus !== "idle"}
          >
            {runsQuery.isFetchingNextPage ? "Loading…" : "Load more runs"}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Compact status breakdown for a session, e.g. "2 completed · 1 failed". */
function StatusMix({ counts }: { counts: Record<string, number> }) {
  const entries = Object.entries(counts);
  return (
    <span className="flex flex-wrap items-center gap-2 font-mono text-2xs tabular-nums">
      {entries.map(([status, count]) => (
        <span key={status} className={runStatusTextClass(status)}>
          {count} {runStatusLabel(status)}
        </span>
      ))}
    </span>
  );
}

/**
 * Sessions view: multi-turn runs grouped by session_id. Each session expands to
 * its runs in order. Sessions are formed when a caller threads runs with a
 * shared session_id (e.g. the invoke API's session field for a conversation).
 */
export function SessionsView() {
  const sessionsQuery = useQuery({
    queryKey: queryKeys.runSessions,
    queryFn: api.getRunSessions,
    refetchInterval: 60_000,
  });
  const retrySessions = useMutation({
    mutationFn: () => sessionsQuery.refetch({ cancelRefetch: false, throwOnError: true }),
  });
  const loading = sessionsQuery.isPending && !sessionsQuery.isFetched;
  const loadFailed = sessionsQuery.isError || (sessionsQuery.isPending && sessionsQuery.isFetched);
  const retryState = retrySessions.isPending
    ? "retrying"
    : sessionsQuery.isError && retrySessions.error === sessionsQuery.error
      ? "failed"
      : "idle";
  const sessions = sessionsQuery.data?.sessions ?? [];
  const [expanded, setExpanded] = useState<string | null>(null);

  return (
    <SectionCard
      title="Sessions"
      description="Multi-turn runs grouped by session — thread runs with a shared session_id to form a conversation."
      flush
      actions={
        <span className="font-mono text-2xs tabular-nums text-muted">
          {loadFailed ? "—" : sessions.length}
        </span>
      }
    >
      {loading ? (
        <div className="p-4">
          <LoadingState variant="list" label="Loading sessions…" />
        </div>
      ) : loadFailed ? (
        <div className="p-3">
          <InlineQueryError
            message="Couldn't load sessions."
            onRetry={() => retrySessions.mutate()}
            retryState={retryState}
          />
        </div>
      ) : sessionsQuery.isSuccess && sessions.length === 0 ? (
        <EmptyState
          compact
          icon={MessagesSquare}
          title="No sessions yet"
          description="Pass a session_id when creating runs (e.g. via the invoke API) to group a conversation's turns here."
        />
      ) : (
        <ul className="divide-y divide-border">
          {sessions.map((session) => {
            const open = expanded === session.session_id;
            return (
              <li key={session.session_id}>
                <button
                  type="button"
                  onClick={() => setExpanded(open ? null : session.session_id)}
                  aria-expanded={open}
                  className="focus-ring flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-hover max-sm:grid max-sm:grid-cols-[auto_minmax(0,1fr)] max-sm:gap-x-2 max-sm:gap-y-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2 max-sm:contents">
                    <ChevronRight
                      className={cn(
                        "h-3.5 w-3.5 shrink-0 text-subtle transition-transform",
                        open && "rotate-90"
                      )}
                      aria-hidden
                    />
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs text-foreground">
                        {session.session_id}
                      </p>
                      <p className="mt-0.5 truncate text-2xs text-muted">
                        {session.workflows.join(", ") || "—"}
                        {session.last_run_at
                          ? ` · ${formatRelativeTime(session.last_run_at)}`
                          : ""}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 max-sm:col-start-2">
                    <StatusMix counts={session.status_counts} />
                    <span className="font-mono text-2xs tabular-nums text-subtle max-sm:whitespace-nowrap">
                      {session.run_count} run{session.run_count === 1 ? "" : "s"}
                    </span>
                  </div>
                </button>
                {open && <SessionRuns session={session} />}
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}
