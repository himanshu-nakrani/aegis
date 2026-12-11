"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GitCompare, History } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  buildDiffHighlightMap,
  VersionDiffView,
  type DiffKind,
} from "@/components/canvas/VersionDiffView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineQueryError } from "@/components/ui/inline-error";
import { LoadingState } from "@/components/ui/loading-state";
import { api, ApiRequestError } from "@/lib/api";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/format-date";
import { queryKeys } from "@/lib/query-keys";
import type { WorkflowVersion, WorkflowVersionListItem } from "@/types/workflow";
import { cn } from "@/lib/utils";
import { InspectorSection } from "@/components/canvas/inspector/InspectorSection";

interface VersionHistoryProps {
  workflowId: string;
  currentVersionId?: string;
  onSelectVersion: (version: WorkflowVersion) => void;
  onDiffHighlight?: (highlights: Record<string, DiffKind> | null) => void;
  embedded?: boolean;
}

export function VersionHistory({
  workflowId,
  currentVersionId,
  onSelectVersion,
  onDiffHighlight,
  embedded = false,
}: VersionHistoryProps) {
  const [loadingVersionId, setLoadingVersionId] = useState<string | null>(null);
  const [diffVersionId, setDiffVersionId] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const { data: published } = useQuery({
    queryKey: queryKeys.published(workflowId),
    queryFn: () => api.getPublished(workflowId),
  });
  const publishedId = published?.published_version_id ?? null;

  const [publishingId, setPublishingId] = useState<string | null>(null);

  const handlePublish = async (versionId: string, versionNumber: number) => {
    if (publishingId) return;
    setPublishingId(versionId);
    try {
      await api.publishVersion(workflowId, versionId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.published(workflowId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.deployDescriptor(workflowId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflow(workflowId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflows });
      toast.success(`v${versionNumber} published — the invoke API now serves it`);
    } catch (error) {
      let message = error instanceof Error ? error.message : "Publish failed";
      if (error instanceof ApiRequestError && error.status === 409 && error.message === "release_check_required") {
        message = "A passing release check is required to publish this version. Open the repair to run a release check first.";
      }
      toast.error(message);
    } finally {
      setPublishingId(null);
    }
  };

  const versionsQuery = useQuery({
    queryKey: queryKeys.workflowVersions(workflowId),
    queryFn: () => api.listVersions(workflowId),
  });
  const loading = versionsQuery.isPending && !versionsQuery.isFetched;
  const loadFailed = versionsQuery.isError || (versionsQuery.isPending && versionsQuery.isFetched);
  const versions = versionsQuery.data;
  const snapshotCount = versionsQuery.isSuccess || versions?.length ? versions?.length : undefined;

  const diffQuery = useQuery({
    queryKey: ["version-diff", workflowId, currentVersionId, diffVersionId],
    queryFn: async () => {
      if (!currentVersionId || !diffVersionId || currentVersionId === diffVersionId) {
        return null;
      }
      const [current, selected] = await Promise.all([
        api.getVersion(workflowId, currentVersionId),
        api.getVersion(workflowId, diffVersionId),
      ]);
      return { current, selected };
    },
    enabled: Boolean(currentVersionId && diffVersionId && currentVersionId !== diffVersionId),
  });
  const diffPair = diffQuery.data;
  const diffLoadFailed = diffQuery.isError || (diffQuery.isPending && diffQuery.isFetched);

  const handleSelect = async (version: WorkflowVersionListItem) => {
    if (loadingVersionId) return;
    setLoadingVersionId(version.id);
    try {
      const fullVersion = await api.getVersion(workflowId, version.id);
      onSelectVersion(fullVersion);
      if (version.id !== currentVersionId) {
        setDiffVersionId(version.id);
      } else {
        setDiffVersionId(null);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load version");
    } finally {
      setLoadingVersionId(null);
    }
  };

  const handleDiffToggle = (versionId: string, event: React.MouseEvent) => {
    event.stopPropagation();
    if (!currentVersionId || versionId === currentVersionId) return;
    setDiffVersionId((current) => (current === versionId ? null : versionId));
  };

  useEffect(() => {
    if (!onDiffHighlight || !diffPair) return;
    onDiffHighlight(buildDiffHighlightMap(diffPair.selected, diffPair.current));
    return () => onDiffHighlight(null);
  }, [diffPair, onDiffHighlight]);

  return (
    <div className={cn("flex flex-col", !embedded && "panel w-64")}>
      {!embedded && (
        <div className="border-b border-border px-3 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary-muted text-primary">
              <History className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground">Version history</p>
              {snapshotCount !== undefined && <p className="text-xs text-muted">{snapshotCount} saved snapshots</p>}
            </div>
          </div>
        </div>
      )}

      {embedded && (
        <div className="mb-3">
          <InspectorSection title="Snapshots" count={snapshotCount}>
            {null}
          </InspectorSection>
        </div>
      )}

      <div className={cn("overflow-y-auto", embedded ? "space-y-1" : "max-h-72 p-2")}>
        {loading && <LoadingState variant="inline" label="Loading versions…" className="px-2 py-3" />}
        {loadFailed && (
          <div role="alert">
            <EmptyState
              compact
              variant="error"
              title="Couldn't load versions"
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={versionsQuery.isFetching}
                  onClick={() => void versionsQuery.refetch()}
                >
                  {versionsQuery.isFetching ? "Retrying…" : "Retry"}
                </Button>
              }
            />
          </div>
        )}
        {versionsQuery.isSuccess && versions?.length === 0 && (
          <EmptyState
            compact
            icon={History}
            title="No versions yet"
            description="Saved snapshots will appear here after workflow changes are versioned."
            className="border-dashed bg-background py-6"
          />
        )}
        {versions?.map((version) => {
          const isActive = version.id === currentVersionId;
          const isDiffTarget = version.id === diffVersionId;
          const isLoading = loadingVersionId === version.id;
          const canDiff = Boolean(currentVersionId && version.id !== currentVersionId);

          return (
            <div key={version.id} className="mb-1.5 flex items-stretch gap-1.5">
              <button
                type="button"
                disabled={Boolean(loadingVersionId)}
                onClick={() => handleSelect(version)}
                className={cn(
                  "min-w-0 flex-1 rounded-lg border px-3 py-2 text-left transition",
                  isActive
                    ? "border-primary/25 bg-primary-muted text-foreground shadow-elev-1"
                    : "border-transparent text-muted hover:border-border hover:bg-surface-hover hover:text-foreground",
                  isDiffTarget && !isActive && "border-warning/40 bg-warning/10 text-foreground",
                  isLoading && "opacity-60"
                )}
              >
                <div className="flex items-center gap-2">
                  <p className="text-sm font-semibold">v{version.version_number}</p>
                  {publishedId === version.id && (
                    <Badge variant="success" className="ml-auto px-1.5 py-0 text-2xs">
                      published
                    </Badge>
                  )}
                  {isActive && (
                    <Badge variant="primary" className={publishedId === version.id ? "px-1.5 py-0 text-2xs" : "ml-auto px-1.5 py-0 text-2xs"}>
                      current
                    </Badge>
                  )}
                  {isDiffTarget && !isActive && (
                    <Badge variant="warning" className="ml-auto px-1.5 py-0 text-2xs">
                      compare
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted">
                  {version.node_count} nodes ·{" "}
                  <time dateTime={version.created_at} title={formatFullTimestamp(version.created_at)}>
                    {formatRelativeTime(version.created_at)}
                  </time>
                </p>
              </button>
              {publishedId !== version.id && (
                <button
                  type="button"
                  title={`Publish v${version.version_number} — the invoke API serves the published version`}
                  onClick={() => void handlePublish(version.id, version.version_number)}
                  disabled={publishingId !== null}
                  className="focus-ring flex shrink-0 items-center justify-center rounded-lg border border-border px-2 font-mono text-2xs text-muted transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
                >
                  {publishingId === version.id ? "Publishing…" : "Publish"}
                </button>
              )}
              {canDiff && (
                <button
                  type="button"
                  title="Compare with current version"
                  onClick={(event) => handleDiffToggle(version.id, event)}
                  className={cn(
                    "flex shrink-0 items-center justify-center rounded-lg border border-border px-2 transition",
                    isDiffTarget
                      ? "border-warning/50 bg-warning/10 text-warning"
                      : "text-muted hover:bg-surface-hover hover:text-foreground"
                  )}
                >
                  <GitCompare className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {diffVersionId && currentVersionId && diffVersionId !== currentVersionId && (
        <div className="mt-3 pt-3">
          <InspectorSection title="Version diff">
            {diffLoadFailed ? (
              <InlineQueryError
                message="Couldn't load version diff"
                onRetry={() => void diffQuery.refetch({ cancelRefetch: false })}
              />
            ) : diffQuery.isLoading && <LoadingState variant="inline" />}
            {diffPair && (
              <VersionDiffView left={diffPair.selected} right={diffPair.current} />
            )}
          </InspectorSection>
        </div>
      )}
    </div>
  );
}
