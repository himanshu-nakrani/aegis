"use client";

import { useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DatasetExamples } from "@/components/runs/DatasetExamples";
import type { ObservabilityErrors } from "@/types/workflow";

type Promotion = { workflowId: string; datasetId?: string; runIds: string[]; signature: string };

export function PromoteCluster({ cluster }: { cluster: ObservabilityErrors["clusters"][number] }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [workflow, setWorkflow] = useState("");
  const [target, setTarget] = useState("");
  const [copied, setCopied] = useState("");
  const members = cluster.members;
  const workflows = Array.from(new Map(members.map((member) => [member.workflow_id, member.workflow_name])).entries());
  const workflowId = workflow || workflows[0]?.[0] || "";
  const selectedMembers = members.filter((member) => member.workflow_id === workflowId);
  const datasets = useQuery({
    queryKey: queryKeys.datasets(workflowId),
    queryFn: () => api.listDatasets(workflowId),
    enabled: open && Boolean(workflowId),
  });
  const datasetId = target || datasets.data?.find((dataset) => dataset.name === "Failure examples")?.id;
  const mutationKey = ["promote-cluster", workflowId];
  const creatingDefault = useIsMutating({
    mutationKey,
    predicate: (mutation) => !(mutation.state.variables as Promotion | undefined)?.datasetId,
  }) > 0;
  const promotion = useMutation({
    mutationKey,
    mutationFn: async ({ workflowId, datasetId, runIds, signature }: Promotion) => {
      const id = datasetId || (await api.createDataset(workflowId, "Failure examples")).id;
      const result = await api.captureRunsToDataset(id, {
        filter: "cluster", run_ids: runIds, cluster_signature: signature, limit: runIds.length,
      });
      return { datasetId: id, ...result };
    },
    onSettled: (result, _error, { workflowId, datasetId }) => {
      if (result) void queryClient.invalidateQueries({ queryKey: queryKeys.dataset(result.datasetId) });
      if (result || !datasetId) return queryClient.invalidateQueries({ queryKey: queryKeys.datasets(workflowId) });
    },
  });
  const pending = promotion.isPending || (!datasetId && creatingDefault);
  const disabled = pending || datasets.isPending || datasets.isError || (!datasetId && datasets.isFetching);
  const promote = () => {
    if (disabled || !selectedMembers.length) return;
    setWorkflow(workflowId);
    promotion.mutate({
      workflowId,
      datasetId,
      runIds: selectedMembers.map((member) => member.run_id),
      signature: cluster.signature,
    }, {
      onSuccess: ({ datasetId, added, skipped }) => {
        setTarget(datasetId);
        setCopied(datasetId);
        toast.success(`Promoted ${added} cluster examples · ${skipped} already saved`);
      },
      onError: (error) => toast.error(error instanceof Error ? error.message : "Failed to promote cluster"),
    });
  };
  return (
    <div className="px-4 pb-3">
      <Button size="sm" variant="outline" onClick={() => setOpen(!open)}>Promote cluster</Button>
      {open && (
        <div className="mt-2 space-y-2 rounded-md border border-border p-3">
          <p className="text-xs text-muted">Promotes only this displayed cluster&apos;s {selectedMembers.length} members in the selected workflow. Other workflows are not copied. Failed outputs remain unlabelled with run provenance.</p>
          <div className="flex flex-wrap gap-2">
            <Select value={workflowId} onValueChange={(id) => { promotion.reset(); setWorkflow(id); setTarget(""); setCopied(""); }}>
              <SelectTrigger size="sm" className="w-52 max-w-full [&>span[data-slot=select-value]]:truncate" aria-label="Cluster workflow"><SelectValue /></SelectTrigger>
              <SelectContent position="popper" align="start" collisionPadding={10} className="max-w-[calc(100vw-20px)]">
                {workflows.map(([id, name]) => <SelectItem key={id} value={id} className="[overflow-wrap:anywhere]">{name} ({members.filter((member) => member.workflow_id === id).length})</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={target || "default"} onValueChange={(id) => { promotion.reset(); setTarget(id === "default" ? "" : id); setCopied(""); }}>
              <SelectTrigger size="sm" className="w-52 [&>span[data-slot=select-value]]:truncate" aria-label="Cluster dataset target"><SelectValue /></SelectTrigger>
              <SelectContent className="max-w-[calc(100vw-20px)]">
                <SelectItem value="default">Failure examples (create if needed)</SelectItem>
                {(datasets.data || []).map((dataset) => <SelectItem key={dataset.id} value={dataset.id} className="[overflow-wrap:anywhere]">{dataset.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <Button size="sm" variant="outline" disabled={disabled} onClick={promote}>{pending ? "Promoting…" : `Promote ${selectedMembers.length} ${selectedMembers.length === 1 ? "run" : "runs"}`}</Button>
          </div>
          {datasets.isError && <Button variant="outline" size="sm" onClick={() => void datasets.refetch()}>Retry datasets</Button>}
          {copied && <DatasetExamples datasetId={copied} />}
        </div>
      )}
    </div>
  );
}
