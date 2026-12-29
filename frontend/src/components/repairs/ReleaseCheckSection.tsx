"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { BlockedSteps } from "@/components/repairs/BlockedSteps";
import { RecordedResponses } from "@/components/repairs/RecordedResponses";
import { Button } from "@/components/ui/button";
import { InlineQueryError } from "@/components/ui/inline-error";
import { SectionCard } from "@/components/ui/section-card";
import { api, ApiRequestError, type FixtureRecord, type RunRepairDetail } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { checkReason, mismatchDetail, RELEASE_CHECK_ANCHOR, releaseProblem } from "@/lib/release-check";

const active = (status?: string) => status === "queued" || status === "running";

/** Check and publish the workflow's current draft, which may be newer than the adopted repair. */
export function ReleaseCheckSection({ workflowId, repair }: { workflowId: string; repair: RunRepairDetail }) {
  const client = useQueryClient();
  const [datasetId, setDatasetId] = useState("");
  // Keyed by what they were recorded for, so a changed draft or dataset never reuses them.
  const [recordings, setRecordings] = useState<Record<string, FixtureRecord[] | null>>({});
  const release = repair.release;

  useEffect(() => {
    // The section renders after the repair loads, too late for the browser's own hash scroll.
    if (window.location.hash === `#${RELEASE_CHECK_ANCHOR}`) document.getElementById(RELEASE_CHECK_ANCHOR)?.scrollIntoView();
  }, []);

  const datasets = useQuery({ queryKey: queryKeys.datasets(workflowId), queryFn: () => api.listDatasets(workflowId) });
  const dataset = useQuery({
    queryKey: queryKeys.dataset(datasetId), queryFn: () => api.getDataset(datasetId), enabled: !!datasetId,
  });
  const recordingKey = `${release?.version_id}:${datasetId}:${dataset.data?.revision}`;
  const records = recordings[recordingKey] ?? null;
  const refresh = () => client.invalidateQueries({ queryKey: queryKeys.runRepair(repair.id) });

  const start = useMutation({
    mutationFn: async ({ revision }: { revision: number }) => {
      const fixtures = records ? await api.createFixtureSet(workflowId, records) : null;
      return api.createReleaseCheck(repair.id, datasetId, revision, fixtures?.id);
    },
    onSuccess: refresh,
    onError: (error) => {
      void client.invalidateQueries({ queryKey: queryKeys.dataset(datasetId) });
      void refresh();
      toast.error(error instanceof Error ? error.message : "Failed to start release check");
    },
  });
  const publish = useMutation({
    mutationFn: ({ versionId, checkId }: { versionId: string; checkId?: string }) =>
      api.publishVersion(workflowId, versionId, checkId),
    onSuccess: (result) => {
      toast.success(`Published v${result.published_version_number}`);
      for (const queryKey of [
        queryKeys.runRepair(repair.id), queryKeys.workflow(workflowId), queryKeys.workflows,
        queryKeys.published(workflowId), queryKeys.deployDescriptor(workflowId), queryKeys.workflowVersions(workflowId),
      ]) void client.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      void refresh();
      toast.error(error instanceof ApiRequestError && error.reason ? releaseProblem(error.reason)
        : error instanceof Error ? error.message : "Failed to publish");
    },
  });

  const title = "5 · Check and publish";
  if (!release) {
    return (
      <SectionCard id={RELEASE_CHECK_ANCHOR} title={title}>
        <p className="text-sm text-muted">This workflow&apos;s current draft can&apos;t be checked from this repair. Open a new repair from a recent run.</p>
      </SectionCard>
    );
  }

  const loading = Boolean(datasetId) && dataset.isPending && !dataset.isFetched;
  const failed = Boolean(datasetId) && (dataset.isError || (dataset.isPending && dataset.isFetched));
  const retryState = dataset.isFetching ? "retrying" : dataset.isError && dataset.errorUpdateCount > 1 ? "failed" : "idle";
  const ready = Boolean(dataset.data) && !failed;
  const latest = repair.validations.find((row) => row.id === release.latest_check_id);
  const running = active(latest?.status);
  const blocked = release.blocked_steps.length > 0;
  const needsRecords = release.recorded_steps.length > 0;
  const edited = release.version_id !== repair.candidate_version_id;
  const stepLabel = (nodeId: string) => release.recorded_steps.find((step) => step.node_id === nodeId)?.label ?? nodeId;

  return (
    <SectionCard id={RELEASE_CHECK_ANCHOR} title={title}
      description="Publishing after a repair needs a passing check of the current draft against a held-out dataset.">
      <div className="space-y-3 text-sm">
        <p>
          <strong>Current draft: v{release.version_number}</strong>
          {edited ? ", edited since this repair was adopted. " : `, from this repair (${repair.adoption_mode}). `}
          <Link className="underline" href={`/workflows/${workflowId}`}>Open the draft in the canvas</Link>
        </p>
        {release.is_published ? (
          <p role="status" className="font-medium text-success">v{release.version_number} is published. To release more changes, save a new draft and check it here.</p>
        ) : (
          <>
            <BlockedSteps steps={release.blocked_steps} release />
            {latest && (
              <div role="status" className="space-y-1 rounded border border-border p-3">
                {running ? <p className="text-muted">Release check of v{latest.candidate_version_number} is {latest.status}…</p> : <>
                  <p className={`font-medium ${release.latest_check_problem ? "text-destructive" : "text-success"}`}>
                    Release check of v{latest.candidate_version_number} {latest.status === "passed" ? "passed" : "did not pass"}
                    {latest.status === "passed" && release.latest_check_problem ? ", but can't be used to publish" : ""}
                  </p>
                  {latest.status !== "passed" && <p className="text-xs text-muted">{checkReason(latest.summary.reason)} {mismatchDetail(latest.summary, stepLabel)}</p>}
                  {release.latest_check_problem && release.latest_check_problem !== "check_not_passed" && (
                    <p className="text-xs text-muted">{releaseProblem(release.latest_check_problem)}</p>
                  )}
                  {!!latest.summary.cases?.length && <p className="text-xs text-muted">Each case&apos;s result is listed under Measured results.</p>}
                </>}
              </div>
            )}
            {(release.passing_check_id || !release.required) && (
              <Button size="sm" disabled={publish.isPending}
                onClick={() => publish.mutate({ versionId: release.version_id, checkId: release.passing_check_id ?? undefined })}>
                {publish.isPending ? "Publishing…" : `Publish v${release.version_number}`}
              </Button>
            )}
            <div className="space-y-3 rounded border border-border p-3">
              <p className="font-medium">Check draft v{release.version_number}</p>
              <p className="text-xs text-muted">
                Use a dataset with at least 2 cases that weren&apos;t used to make the repair, each with an exact expected output.
                {release.uses_models && ` Model steps run for real, limited to ${release.max_total_tokens.toLocaleString()} tokens in total.`}
              </p>
              <label className="block text-sm">Regression dataset
                <select className="mt-1 block w-full rounded border border-border bg-surface-input p-2" value={datasetId}
                  disabled={start.isPending}
                  onChange={(event) => setDatasetId(event.target.value)}>
                  <option value="">Select an owned dataset</option>
                  {datasets.data?.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.item_count} cases</option>)}
                </select>
              </label>
              {loading && <p role="status" className="text-xs text-muted">Loading dataset details…</p>}
              {failed && (
                <InlineQueryError
                  message="Couldn't load dataset details"
                  detail={dataset.error instanceof Error ? dataset.error.message : undefined}
                  retryState={retryState}
                  onRetry={() => { void dataset.refetch({ cancelRefetch: false }); }}
                />
              )}
              {ready && (
                <details className="rounded border border-border p-2 text-xs">
                  <summary>Evaluation data preview · dataset revision {dataset.data!.revision}</summary>
                  {dataset.data!.items.map((item) => (
                    <p key={item.id} className="mt-1 break-words text-muted">
                      {JSON.stringify(item.input_text)} → {item.expected_output === null ? "Missing expectation" : JSON.stringify(item.expected_output)}
                    </p>
                  ))}
                </details>
              )}
              {ready && !dataset.isFetching && dataset.data!.items.length === 0 && (
                <p className="text-xs text-muted">This dataset has no evaluation cases.</p>
              )}
              {needsRecords && !blocked && (
                <RecordedResponses
                  key={recordingKey}
                  repairId={repair.id} steps={release.recorded_steps} maxTokens={release.max_total_tokens}
                  disabled={start.isPending || running}
                  options={ready && dataset.data!.items.length
                    ? { purpose: "release_check", dataset_id: datasetId, dataset_revision: dataset.data!.revision } : null}
                  onChange={(next) => setRecordings((all) => ({ ...all, [recordingKey]: next }))}
                />
              )}
              <Button size="sm" variant={release.passing_check_id ? "outline" : "default"}
                disabled={
                  blocked || running || start.isPending || publish.isPending || !ready || dataset.isFetching ||
                  !dataset.data?.items.length || (needsRecords && !records)
                }
                onClick={() => dataset.data && start.mutate({ revision: dataset.data.revision })}>
                {start.isPending ? "Running release check…" : "Run release check"}
              </Button>
              {needsRecords && !blocked && !records && ready && (
                <p className="text-xs text-muted">Answer every recorded request to run the check.</p>
              )}
            </div>
          </>
        )}
      </div>
    </SectionCard>
  );
}
