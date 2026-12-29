"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { api, ApiRequestError, type ReleaseStatus } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { RELEASE_CHECK_ANCHOR, repairHref } from "@/lib/release-check";

/** What stands between this version and publishing, and the page that resolves it (if one does). */
function nextStep(workflowId: string, status: ReleaseStatus) {
  const version = `v${status.version_number}`;
  if (!status.repair_id) return {
    title: `${version} needs a release check`,
    description: "No open repair can run the check. Open a recent run, choose Fix this run, and adopt the repair to check and publish it.",
  };
  if (!status.repair_adopted) return {
    title: `${version} is a repair that hasn't been adopted`,
    description: "Adopt the repair as the draft first. You can then check it and publish it from the same page.",
    label: "Open repair", href: repairHref(workflowId, status.repair_id),
  };
  if (!status.is_current_draft) return {
    title: `${version} isn't the current draft`,
    description: `Only the current draft can be checked. To publish ${version}, load it from version history, save it as a new version, then check that draft. Or check and publish the current draft instead.`,
    label: "Check current draft", href: repairHref(workflowId, status.repair_id, RELEASE_CHECK_ANCHOR),
  };
  return {
    title: `${version} needs a release check`,
    description: `This workflow was repaired, so ${version} must pass a release check before it can be published. Choose a dataset and run the check on the repair page, then publish from there or here.`,
    label: "Go to release check", href: repairHref(workflowId, status.repair_id, RELEASE_CHECK_ANCHOR),
  };
}

/**
 * Publish a saved version, sending the passing release check when the server
 * requires one. Without one, the returned dialog leads to where it can be run.
 */
export function usePublishVersion({ workflowId, dirty, onPublished }: {
  workflowId?: string;
  /** The canvas has unsaved edits, which leaving for the repair page would discard. */
  dirty?: boolean;
  onPublished: (versionNumber: number) => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<ReleaseStatus | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const publish = async (versionId: string) => {
    if (!workflowId || publishingId) return;
    setPublishingId(versionId);
    const block = (status: ReleaseStatus) => { setBlocked(status); setDialogOpen(true); };
    try {
      // An older backend has no status endpoint. Publishing still enforces the check, so ask it directly.
      const status = await api.getReleaseStatus(workflowId, versionId).catch((error: unknown) => {
        if (error instanceof ApiRequestError && error.status === 404) return null;
        throw error;
      });
      if (status?.required && !status.passing_check_id) {
        block(status);
        return;
      }
      const result = await api.publishVersion(workflowId, versionId, status?.passing_check_id ?? undefined);
      // Keep VersionHistory / DeploySheet / any getPublished consumer in sync.
      for (const queryKey of [
        queryKeys.published(workflowId), queryKeys.deployDescriptor(workflowId),
        queryKeys.workflow(workflowId), queryKeys.workflows,
      ]) void queryClient.invalidateQueries({ queryKey });
      onPublished(result.published_version_number);
    } catch (error) {
      if (error instanceof ApiRequestError && error.message === "release_check_required") {
        // The check went stale between the lookup and the publish.
        const status = await api.getReleaseStatus(workflowId, versionId).catch(() => null);
        if (status) {
          block(status);
          return;
        }
        toast.error("A passing release check is required to publish this version. Open the repair to run one.");
        return;
      }
      toast.error(error instanceof Error ? error.message : "Failed to publish version");
    } finally {
      setPublishingId(null);
    }
  };

  const step = workflowId && blocked ? nextStep(workflowId, blocked) : null;
  const dialog = step && (
    <ConfirmDialog
      open={dialogOpen}
      onOpenChange={setDialogOpen}
      title={step.title}
      description={step.href && dirty
        ? `${step.description} You have unsaved changes: save them first, or they'll be lost when you leave the canvas.`
        : step.description}
      cancelLabel="Stay here"
      confirmLabel={step.label ?? "OK"}
      onConfirm={() => { if (step.href) router.push(step.href); }}
    />
  );
  return { publish, publishingId, dialog };
}
