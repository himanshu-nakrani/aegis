"use client";

import { useEffect, useState } from "react";
import { Loader2, PackageCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import {
  pluginApi,
  type PluginConfigurationValue,
  type PluginConfigurationField,
  type PluginInstallation,
} from "@/lib/plugin-api";
import { PluginConfigurationFields, PluginSafetyNote } from "./PluginFields";

function InstallationConfigurationDialog({
  installation,
  open,
  onOpenChange,
  onSaved,
}: {
  installation: PluginInstallation;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const [configuration, setConfiguration] = useState<Record<string, PluginConfigurationValue>>({});
  const [saving, setSaving] = useState(false);
  const [fields, setFields] = useState<PluginConfigurationField[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setConfiguration(installation.configuration);
    void pluginApi.getRelease(installation.release_id)
      .then((release) => {
        // Read the immutable installed release, never the latest manifest, so
        // fields shown here exactly match the server's upgrade/config contract.
        setFields(release.manifest.configuration);
      })
      .catch((reason: unknown) => toast.error(reason instanceof Error ? reason.message : "Could not load configuration schema"))
      .finally(() => setLoading(false));
  }, [open, installation]);

  const save = async () => {
    setSaving(true);
    try {
      await pluginApi.updateInstallation(installation.id, { configuration });
      await onSaved();
      toast.success(`Saved ${installation.name} configuration`);
      onOpenChange(false);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "Could not save configuration");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Configure {installation.name}</DialogTitle>
          <DialogDescription>
            Values apply to your pinned v{installation.version}. Package configuration never accepts credential secrets.
          </DialogDescription>
        </DialogHeader>
        {loading ? <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted" /> : (
          <PluginConfigurationFields fields={fields} values={configuration} onChange={setConfiguration} prefix="configure-plugin" />
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving || loading} className="gap-2">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}Save configuration
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function InstalledPlugins({
  installations,
  onChanged,
}: {
  installations: PluginInstallation[];
  onChanged: () => Promise<void>;
}) {
  const [configuring, setConfiguring] = useState<PluginInstallation | null>(null);
  const [uninstalling, setUninstalling] = useState<PluginInstallation | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (installations.length === 0) {
    return (
      <EmptyState
        icon={PackageCheck}
        title="No plugins installed"
        description="Discover declarative community nodes, review their adapters and destinations, then install a pinned release."
      />
    );
  }

  const toggle = async (installation: PluginInstallation) => {
    setBusyId(installation.id);
    try {
      await pluginApi.updateInstallation(installation.id, { enabled: !installation.enabled });
      await onChanged();
      toast.success(`${installation.enabled ? "Disabled" : "Enabled"} ${installation.name}`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "Could not update installation");
    } finally {
      setBusyId(null);
    }
  };

  const upgrade = async (installation: PluginInstallation) => {
    setBusyId(installation.id);
    try {
      await pluginApi.upgrade(installation.id);
      await onChanged();
      toast.success(`Upgraded ${installation.name} to the latest release`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "Could not upgrade plugin");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <PluginSafetyNote compact />
      <div className="grid gap-3 lg:grid-cols-2">
        {installations.map((installation) => (
          <Card key={installation.id} className="flex h-full flex-col gap-4 p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <h2 className="truncate text-base font-semibold text-foreground">{installation.name}</h2>
                <p className="text-xs text-muted">v{installation.version} · by {installation.provenance.publisher.name}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-xs text-muted">{installation.enabled ? "Enabled" : "Disabled"}</span>
                <Switch
                  checked={installation.enabled}
                  onCheckedChange={() => void toggle(installation)}
                  disabled={busyId === installation.id}
                  aria-label={`${installation.enabled ? "Disable" : "Enable"} ${installation.name}`}
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Badge variant={installation.enabled ? "success" : "outline"}>{installation.enabled ? "Available" : "Not executable"}</Badge>
              {installation.update_available && <Badge variant="warning">Update available</Badge>}
              <Badge variant="outline">{installation.nodes.length} nodes</Badge>
            </div>
            <ul className="space-y-1 text-xs text-muted">
              {installation.nodes.map((node) => (
                <li key={node.type} className="flex justify-between gap-3">
                  <span className="truncate">{node.label}</span>
                  <span className="shrink-0 text-subtle">{node.adapter_type}</span>
                </li>
              ))}
            </ul>
            <div className="space-y-1 border-t border-border-mid pt-3 text-xs text-subtle">
              <p>Release generation {installation.provenance.publication_generation} · {installation.provenance.license}</p>
              <p className="break-all font-mono">SHA-256 {installation.provenance.manifest_hash}</p>
            </div>
            <div className="mt-auto flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfiguring(installation)}>Configure</Button>
              {installation.update_available && (
                <Button variant="outline" size="sm" onClick={() => void upgrade(installation)} disabled={busyId === installation.id} className="gap-2">
                  {busyId === installation.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Upgrade
                </Button>
              )}
              <Button variant="ghost" size="sm" className="ml-auto gap-1.5 text-destructive" onClick={() => setUninstalling(installation)}>
                <Trash2 className="h-3.5 w-3.5" />Uninstall
              </Button>
            </div>
          </Card>
        ))}
      </div>
      {configuring && (
        <InstallationConfigurationDialog
          installation={configuring}
          open={Boolean(configuring)}
          onOpenChange={(open) => { if (!open) setConfiguring(null); }}
          onSaved={onChanged}
        />
      )}
      <ConfirmDialog
        open={Boolean(uninstalling)}
        onOpenChange={(open) => { if (!open) setUninstalling(null); }}
        title={`Uninstall ${uninstalling?.name || "plugin"}?`}
        description="Its custom nodes will no longer resolve. Workflows that still use them must remove or replace those nodes before running. Publication and publisher ownership are unaffected."
        confirmLabel="Uninstall plugin"
        loadingLabel="Uninstalling…"
        variant="destructive"
        onConfirm={async () => {
          if (!uninstalling) return;
          try {
            await pluginApi.uninstall(uninstalling.id);
            await onChanged();
            toast.success(`Uninstalled ${uninstalling.name}`);
          } catch (reason) {
            toast.error(reason instanceof Error ? reason.message : "Could not uninstall plugin");
            throw reason;
          }
        }}
      />
    </>
  );
}
