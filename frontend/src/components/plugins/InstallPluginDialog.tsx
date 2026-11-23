"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  initialPluginConfiguration,
  PluginConfigurationFields,
  PluginDestinations,
  PluginSafetyNote,
} from "./PluginFields";
import {
  pluginApi,
  type PluginConfigurationValue,
  type PluginDetail,
  type PluginInstallation,
  type PluginSummary,
} from "@/lib/plugin-api";

interface InstallPluginDialogProps {
  plugin: PluginSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInstalled: (installation: PluginInstallation) => Promise<void>;
}

export function InstallPluginDialog({
  plugin,
  open,
  onOpenChange,
  onInstalled,
}: InstallPluginDialogProps) {
  const [detail, setDetail] = useState<PluginDetail | null>(null);
  const [releaseId, setReleaseId] = useState<string | undefined>();
  const [configuration, setConfiguration] = useState<Record<string, PluginConfigurationValue>>({});
  const [loading, setLoading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !plugin) return;
    setLoading(true);
    setDetail(null);
    setError(null);
    setReleaseId(undefined);
    setConfiguration({});
    void pluginApi.get(plugin.id)
      .then((result) => {
        setDetail(result);
        setConfiguration(initialPluginConfiguration(result.manifest.configuration));
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not load package"))
      .finally(() => setLoading(false));
  }, [open, plugin]);

  const handleInstall = async () => {
    if (!plugin || !detail) return;
    setInstalling(true);
    setError(null);
    try {
      const installation = await pluginApi.install(plugin.id, releaseId, configuration);
      await onInstalled(installation);
      toast.success(`Installed ${plugin.name} ${installation.version}`);
      onOpenChange(false);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Could not install package";
      setError(message);
      toast.error(message);
    } finally {
      setInstalling(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Review and install {plugin?.name || "plugin"}</DialogTitle>
          <DialogDescription>
            Inspect exactly which existing runtime adapters and network actions this package declares.
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <div className="flex justify-center p-8"><Loader2 className="h-5 w-5 animate-spin text-muted" /></div>
        ) : detail ? (
          <div className="space-y-4">
            <PluginSafetyNote />
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline">v{detail.version}</Badge>
              <Badge variant="outline">{detail.manifest.license}</Badge>
              <Badge variant="warning">Unverified publisher</Badge>
            </div>
            <div className="grid gap-2 text-xs sm:grid-cols-2">
              <p className="text-muted">Publisher <span className="ml-2 text-foreground">{detail.publisher.name}</span></p>
              <p className="break-all text-muted">Manifest SHA-256 <span className="ml-2 font-mono text-foreground">{detail.manifest_hash}</span></p>
            </div>
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted">{detail.manifest.nodes.length} declared node{detail.manifest.nodes.length === 1 ? "" : "s"}</p>
              <div className="divide-y divide-border rounded-md border border-border">
                {detail.manifest.nodes.map((node) => (
                  <div key={node.key} className="p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-medium text-foreground">{node.display_name}</p>
                      <Badge variant="outline">
                        {node.action ? node.action.kind.toUpperCase() : `${node.adapter_type} adapter`}
                      </Badge>
                    </div>
                    {node.description && <p className="mt-1 text-xs leading-5 text-muted">{node.description}</p>}
                  </div>
                ))}
              </div>
            </div>
            <PluginDestinations urls={detail.manifest.nodes.map((node) => node.action?.url).filter((url): url is string => Boolean(url))} />
            <PluginConfigurationFields
              fields={detail.manifest.configuration}
              values={configuration}
              onChange={setConfiguration}
              prefix="install-plugin"
            />
            {detail.releases.length > 1 && (
              <div className="space-y-1.5">
                <label htmlFor="plugin-release" className="text-xs font-medium text-muted">Release to install</label>
                <select
                  id="plugin-release"
                  className="h-9 w-full rounded-md border border-border bg-surface-input px-3 text-sm text-foreground"
                  value={releaseId || detail.latest_release_id || ""}
                  onChange={(event) => setReleaseId(event.target.value)}
                >
                  {detail.releases.map((release) => (
                    <option key={release.id} value={release.id}>v{release.version}</option>
                  ))}
                </select>
              </div>
            )}
            {error && <p role="alert" className="text-xs leading-5 text-destructive">{error}</p>}
          </div>
        ) : (
          <p role="alert" className="text-sm text-destructive">{error || "Package details are unavailable."}</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={installing}>Cancel</Button>
          <Button onClick={handleInstall} disabled={!detail || installing || loading} className="gap-2">
            {installing && <Loader2 className="h-4 w-4 animate-spin" />}
            {installing ? "Installing…" : "Install declarative package"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
