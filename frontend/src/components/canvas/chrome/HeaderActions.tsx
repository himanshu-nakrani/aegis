"use client";

import * as React from "react";
import { Compass, Download, MoreHorizontal, Rocket, Save, Upload } from "lucide-react";

import { startCanvasTour } from "@/components/onboarding/CanvasTour";
import { DeploySheet } from "@/components/canvas/chrome/DeploySheet";
import { usePublishVersion } from "@/components/canvas/use-publish-version";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "sonner";
import { formatShortcutKeys } from "@/lib/shortcuts";

export function HeaderActions({
  workflowId,
  versionId,
  dirty,
  onSave,
  onSaveAsNew,
  onImport,
  onExport,
  isSaving,
  disabled,
}: {
  /** Current workflow — required to publish/deploy. */
  workflowId?: string;
  /** Active/current version to publish. When absent, Publish is disabled. */
  versionId?: string;
  /** Unsaved canvas edits exist. */
  dirty?: boolean;
  onSave: () => void;
  onSaveAsNew: () => void;
  onImport: () => void;
  onExport: () => void;
  isSaving?: boolean;
  disabled?: boolean;
}) {
  const [deployOpen, setDeployOpen] = React.useState(false);
  const { publish, publishingId, dialog } = usePublishVersion({
    workflowId,
    dirty,
    onPublished: (versionNumber) => {
      toast.success(`Published v${versionNumber}`);
      setDeployOpen(true);
    },
  });

  const canPublish = !!workflowId && !!versionId;

  return (
    <div className="flex items-center gap-2">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            onClick={onSave}
            disabled={disabled || isSaving}
          >
            <Save className="h-4 w-4" />
            {isSaving ? "Saving…" : "Save"}
          </Button>
        </TooltipTrigger>
        <TooltipContent>Save · {formatShortcutKeys(["⌘", "S"])}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            onClick={() => { if (versionId) void publish(versionId); }}
            disabled={disabled || !canPublish || publishingId !== null}
          >
            <Rocket className="h-4 w-4" />
            {publishingId !== null ? "Publishing…" : "Publish"}
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {canPublish
            ? "Publish this version & get deploy details"
            : "Save a version to publish"}
        </TooltipContent>
      </Tooltip>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="More actions"
            disabled={disabled}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onSelect={onSaveAsNew}>
            <Save className="h-4 w-4" />
            Save as new version
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => setDeployOpen(true)}
            disabled={!workflowId}
          >
            <Rocket className="h-4 w-4" />
            Deploy details…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onImport}>
            <Upload className="h-4 w-4" />
            Import JSON…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onExport}>
            <Download className="h-4 w-4" />
            Export JSON
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => startCanvasTour()}>
            <Compass className="h-4 w-4" />
            Canvas tour
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {dialog}

      {workflowId ? (
        <DeploySheet
          open={deployOpen}
          onOpenChange={setDeployOpen}
          workflowId={workflowId}
        />
      ) : null}
    </div>
  );
}
