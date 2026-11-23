"use client";

import { useState } from "react";
import { FilePlus2, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Label } from "@/components/ui/label";
import { PluginSafetyNote } from "./PluginFields";
import { ManifestEditor } from "./PluginFields";
import { pluginApi, type PluginDraft } from "@/lib/plugin-api";

const EXAMPLE_MANIFEST = {
  schema_version: 1,
  slug: "example-connector",
  name: "Example connector",
  version: "1.0.0",
  description: "Fetch public JSON through the existing bounded HTTP adapter.",
  publisher: { name: "Your team", verified: false },
  category: "tools",
  license: "MIT",
  categories: ["http"],
  configuration: [
    {
      key: "region",
      label: "Result region",
      type: "string",
      required: false,
      default: "global",
    },
  ],
  nodes: [
    {
      key: "fetch-items",
      display_name: "Fetch items",
      description: "POST a bounded request to the declared public API endpoint.",
      category: "tools",
      icon: "globe",
      adapter_type: "tool",
      action: {
        kind: "http",
        method: "POST",
        url: "https://api.example.com/items?region={{plugin.config.region}}",
        headers: { Accept: "application/json" },
        body: "{\"query\":{{input}}}",
      },
    },
  ],
};

export function PluginPublisher({
  drafts,
  onChanged,
}: {
  drafts: PluginDraft[];
  onChanged: () => Promise<void>;
}) {
  const [editing, setEditing] = useState<PluginDraft | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [text, setText] = useState(JSON.stringify(EXAMPLE_MANIFEST, null, 2));
  const [saving, setSaving] = useState(false);
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<PluginDraft | null>(null);

  const openEditor = (draft: PluginDraft | null) => {
    setEditing(draft);
    setText(JSON.stringify(draft?.manifest || EXAMPLE_MANIFEST, null, 2));
    setEditorOpen(true);
  };

  const save = async (publish: boolean) => {
    let manifest: unknown;
    try {
      manifest = JSON.parse(text);
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        throw new Error("Manifest must be a JSON object");
      }
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "Manifest is not valid JSON");
      return;
    }
    setSaving(true);
    try {
      const draft = editing
        ? await pluginApi.updateDraft(editing.id, manifest)
        : await pluginApi.createDraft(manifest);
      if (publish) await pluginApi.publishDraft(draft.id);
      await onChanged();
      toast.success(publish ? `Published ${draft.manifest.name}` : `Saved ${draft.manifest.name} draft`);
      setEditorOpen(false);
      setEditing(null);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "Could not save plugin");
    } finally {
      setSaving(false);
    }
  };

  const publish = async (draft: PluginDraft) => {
    setPublishingId(draft.id);
    try {
      await pluginApi.publishDraft(draft.id);
      await onChanged();
      toast.success(`Published ${draft.manifest.name} ${draft.manifest.version}`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "Could not publish plugin");
    } finally {
      setPublishingId(null);
    }
  };

  return (
    <>
      <div className="flex justify-end">
        <Button size="sm" onClick={() => openEditor(null)} className="gap-1.5">
          <FilePlus2 className="h-3.5 w-3.5" />New package
        </Button>
      </div>
      {drafts.length === 0 ? (
        <EmptyState
          icon={Upload}
          title="No package drafts"
          description="Publish a declarative manifest built from existing runtime adapters and bounded HTTP or GraphQL actions."
          action={<Button variant="outline" size="sm" onClick={() => openEditor(null)}>Create your first package</Button>}
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {drafts.map((draft) => (
            <Card key={draft.id} className="flex h-full flex-col gap-4 p-5">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-base font-semibold text-foreground">{draft.manifest.name}</h2>
                  <Badge variant={draft.published_version ? "success" : "outline"}>{draft.published_version ? "Published" : "Draft"}</Badge>
                </div>
                <p className="text-xs text-muted">v{draft.manifest.version} · {draft.manifest.slug}</p>
              </div>
              <p className="line-clamp-3 text-sm leading-6 text-muted">{draft.manifest.description}</p>
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">{draft.manifest.nodes.length} nodes</Badge>
                <Badge variant="outline">{draft.manifest.category}</Badge>
                {draft.published_version && <Badge variant="outline">Published v{draft.published_version}</Badge>}
              </div>
              <div className="mt-auto flex gap-2 border-t border-border-mid pt-3.5">
                <Button variant="outline" size="sm" onClick={() => openEditor(draft)}>Edit draft</Button>
                <Button size="sm" className="gap-2" onClick={() => void publish(draft)} disabled={publishingId !== null}>
                  {publishingId === draft.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {draft.published_version ? "Publish release" : "Publish"}
                </Button>
                <Button variant="ghost" size="sm" className="ml-auto text-destructive" onClick={() => setDeleting(draft)}>Delete</Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="max-h-[calc(100vh-2rem)] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.manifest.name}` : "Create a community package"}</DialogTitle>
            <DialogDescription>
              Define nodes as data. Arbitrary code, downloaded artifacts, embedded credentials, and publisher-owned workflow references are not accepted.
            </DialogDescription>
          </DialogHeader>
          <PluginSafetyNote compact />
          <div className="space-y-1.5">
            <Label htmlFor="plugin-manifest">Manifest JSON</Label>
            <p id="plugin-manifest-help" className="text-xs leading-5 text-muted">
              Node IDs resolve as <code>plugin:slug:key</code>. Use an existing adapter and config_template, or an HTTP/GraphQL action. Configuration is referenced as <code>{"{{plugin.config.key}}"}</code>.
            </p>
            <ManifestEditor id="plugin-manifest" value={text} onChange={setText} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditorOpen(false)} disabled={saving}>Cancel</Button>
            <Button variant="outline" onClick={() => void save(false)} disabled={saving}>Validate and save draft</Button>
            <Button onClick={() => void save(true)} disabled={saving} className="gap-2">
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}Save and publish
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={`Delete ${deleting?.manifest.name || "package"}?`}
        description="Deleting a package removes its draft and published releases. Packages with installations cannot be deleted."
        confirmLabel="Delete package"
        loadingLabel="Deleting…"
        variant="destructive"
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await pluginApi.deleteDraft(deleting.id);
            await onChanged();
            toast.success(`Deleted ${deleting.manifest.name}`);
          } catch (reason) {
            toast.error(reason instanceof Error ? reason.message : "Could not delete package");
            throw reason;
          }
        }}
      />
    </>
  );
}
