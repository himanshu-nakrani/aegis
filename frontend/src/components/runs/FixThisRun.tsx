"use client";

import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import type { WorkflowRun } from "@/types/workflow";

export function FixThisRun({ run, dirty = false }: { run: WorkflowRun; dirty?: boolean }) {
  const router = useRouter();
  const open = useMutation({
    mutationFn: () => api.createRunRepair(run.id),
    onSuccess: (repair) => router.push(`/workflows/${repair.workflow_id}/repairs/${repair.id}`),
  });
  if (!run.workflow_id || !["completed", "failed", "cancelled"].includes(run.status)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" onClick={() => open.mutate()} disabled={dirty || open.isPending}>
        {open.isPending ? "Opening repair…" : "Fix this run"}
      </Button>
      {dirty && <span className="text-xs text-muted">Save or discard canvas edits before opening repair.</span>}
      {open.error && <span role="alert" className="text-xs text-destructive">{open.error.message}</span>}
    </div>
  );
}
