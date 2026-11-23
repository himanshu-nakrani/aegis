"use client";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { RepairWorkspace } from "@/components/repairs/RepairWorkspace";
import { useDocumentTitle } from "@/hooks/use-document-title";

export default function RepairWorkspacePage({ params }: { params: { id: string; repairId: string } }) {
  useDocumentTitle("Repair run");
  return (
    <ErrorBoundary title="Run repair workspace failed to load">
      <RepairWorkspace workflowId={params.id} repairId={params.repairId} />
    </ErrorBoundary>
  );
}
