"use client";

import dynamic from "next/dynamic";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { CanvasTour } from "@/components/onboarding/CanvasTour";
import { recordWorkflowVisit } from "@/lib/recent-workflows";
import Link from "next/link";
import { RefreshCw, Workflow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiConnectionState } from "@/components/ui/connection-state";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingState } from "@/components/ui/loading-state";
import { api, ApiRequestError } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import type { WorkflowGraph } from "@/types/workflow";

const WorkflowCanvas = dynamic(
  () => import("@/components/canvas/WorkflowCanvas").then((mod) => mod.WorkflowCanvas),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-screen items-center justify-center bg-background text-muted">
        <div className="flex items-center gap-2">
          <span className="h-2 w-2 animate-pulse rounded-full bg-primary" />
          Loading canvas…
        </div>
      </div>
    ),
  }
);

export default function WorkflowPage({ params }: { params: { id: string } }) {
  const {
    data: workflow,
    isLoading: loading,
    error,
    refetch,
  } = useQuery({
    retry: 1,
    queryKey: queryKeys.workflow(params.id),
    queryFn: () => api.getWorkflow(params.id),
  });

  useDocumentTitle(workflow?.name?.trim() || null);

  const workflowIdForRecents = workflow?.id;
  const workflowNameForRecents = workflow?.name;
  useEffect(() => {
    if (workflowIdForRecents && workflowNameForRecents) {
      recordWorkflowVisit(workflowIdForRecents, workflowNameForRecents);
    }
  }, [workflowIdForRecents, workflowNameForRecents]);

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center">
        <LoadingState variant="inline" label="Loading workflow…" />
      </div>
    );
  }

  if (error) {
    const message = error instanceof Error ? error.message : "Failed to load workflow";
    const status = error instanceof ApiRequestError ? error.status : undefined;
    const isNotFound = status === undefined ? /not found|404/i.test(message) : status === 404;
    const isAuth = status === undefined
      ? /unauthorized|401|sign in|forbidden|403/i.test(message)
      : status === 401 || status === 403;
    const isNetwork = status === undefined && /fetch|network|connection/i.test(message);
    const isRetryable = status !== undefined &&
      (status === 408 || status === 429 || (status >= 500 && status < 600));
    const retry = () => {
      void refetch();
    };

    const title = isNotFound
      ? "Workflow not found"
      : isAuth
        ? "Sign in required"
        : isNetwork
          ? "Couldn't reach the server"
          : "Couldn't load workflow";

    const description = isNotFound
      ? "This workflow may have been deleted or you may not have access."
      : isAuth
        ? "Sign in to view this workflow."
        : isNetwork
          ? "Couldn't reach the server — check your connection."
          : message;

    if (isNetwork) {
      return (
        <div className="flex h-screen items-center justify-center bg-background p-6">
          <div className="w-full max-w-5xl">
            <ApiConnectionState
              title={title}
              description={description}
              error={error}
              onRetry={retry}
            />
          </div>
        </div>
      );
    }

    return (
      <div className="flex h-screen items-center justify-center p-6">
        <EmptyState
          icon={Workflow}
          variant={isNotFound ? "error" : "default"}
          title={title}
          description={description}
          action={
            isRetryable && (
              <Button type="button" onClick={retry}>
                <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
                Retry
              </Button>
            )
          }
          secondaryAction={
            <Button asChild variant="outline">
              <Link href="/">Back to workflows</Link>
            </Button>
          }
        />
      </div>
    );
  }

  if (!workflow?.latest_version) {
    return (
      <div className="flex h-screen items-center justify-center p-6">
        <EmptyState
          icon={Workflow}
          title="Workflow not found"
          description="It may have been deleted or you may not have access."
          action={
            <Button asChild variant="outline">
              <Link href="/">Back to workflows</Link>
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <ErrorBoundary title="Workflow editor failed to load">
      <WorkflowCanvas
        key={workflow.id}
        workflowId={workflow.id}
        workflowName={workflow.name}
        initialGraph={workflow.latest_version.graph_json as WorkflowGraph}
        versionId={workflow.latest_version.id}
        draftRevision={workflow.draft_revision}
      />
      <CanvasTour />
    </ErrorBoundary>
  );
}
