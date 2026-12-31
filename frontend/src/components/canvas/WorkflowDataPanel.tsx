"use client";

import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { BookOpen, Brain, ChevronRight, FileText, Plus, RefreshCw, Upload } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineQueryError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { LoadingState } from "@/components/ui/loading-state";
import { RowDeleteButton } from "@/components/ui/row-delete-button";
import { VirtualList } from "@/components/ui/virtual-list";
import { InspectorSection, PanelStat, PanelStatGrid } from "@/components/canvas/inspector/InspectorSection";
import { api, ApiRequestError } from "@/lib/api";
import { pollJob } from "@/lib/job-poll";
import { queryKeys } from "@/lib/query-keys";
import { DOCUMENT_ACCEPT, ingestionSummary } from "@/components/knowledge/media-upload";
import type { KnowledgeDocument, KnowledgeUploadResponse } from "@/lib/api";
type MediaDocument = KnowledgeDocument & { media_kind?: string | null; processing?: string | null };
type MediaUploadResponse = KnowledgeUploadResponse & {
  media_kind?: string | null;
  processing?: string | null;
  processing_model?: string | null;
  truncated?: boolean;
};

interface WorkflowDataPanelProps {
  workflowId: string;
  active: boolean;
}

type ConfirmAction = { type: "delete-doc"; id: string } | { type: "clear-memory"; namespace?: string };

export function WorkflowDataPanel({ workflowId, active }: WorkflowDataPanelProps) {
  const queryClient = useQueryClient();
  const baseId = useId();
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [reindexing, setReindexing] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [uploadStatus, setUploadStatus] = useState<{ error: boolean; message: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const confirmOpenerRef = useRef<HTMLButtonElement | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement>(null);
  const summaryRef = useRef<HTMLElement>(null);

  const openConfirm = (opener: HTMLButtonElement, action: ConfirmAction) => {
    confirmOpenerRef.current = opener;
    setConfirmAction(action);
  };

  const docsQuery = useQuery({
    queryKey: queryKeys.workflowKnowledge(workflowId),
    queryFn: () => api.listKnowledge(workflowId),
    enabled: active,
  });
  const { data: docs = [], isLoading: docsLoading } = docsQuery;
  const mediaDocs = docs as MediaDocument[];
  const docsLoadFailed = docsQuery.isError || (docsQuery.isPending && docsQuery.isFetched);
  const memoryQuery = useQuery({
    queryKey: queryKeys.workflowMemory(workflowId),
    queryFn: () => api.getWorkflowMemory(workflowId),
    enabled: active,
  });
  const memoryLoading = memoryQuery.isPending && !memoryQuery.isFetched;
  const memoryLoadFailed = memoryQuery.isError || (memoryQuery.isPending && memoryQuery.isFetched);
  const memoryCountUnknown = memoryLoading || memoryLoadFailed;
  const memory = memoryQuery.data?.namespaces || {};
  const loading = docsLoading || memoryLoading;

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.workflowKnowledge(workflowId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workflowMemory(workflowId) }),
    ]);
  };

  const handleAddDoc = async () => {
    if (!text.trim()) {
      toast.error("Document text is required");
      return;
    }
    setSaving(true);
    try {
      await api.createKnowledge(workflowId, {
        title: title.trim() || undefined,
        text: text.trim(),
      });
      setTitle("");
      setText("");
      await refresh();
      toast.success("Knowledge document added");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to add document");
    } finally {
      setSaving(false);
    }
  };
  const handleUploadDoc = async () => {
    if (!uploadFile) {
      setUploadStatus({ error: true, message: "Choose a file to upload." });
      return;
    }
    setUploading(true);
    setUploadStatus(null);
    try {
      const result = await api.uploadKnowledgeDocument(workflowId, uploadFile, title.trim() || undefined);
      const mediaResult = result as MediaUploadResponse;
      setUploadFile(null);
      setFileInputKey((key) => key + 1);
      await queryClient.invalidateQueries({ queryKey: queryKeys.workflowKnowledge(workflowId) });
      setUploadStatus({
        error: false,
        message: `${result.chunks_created} searchable chunks indexed from ${result.filename}. ${ingestionSummary(mediaResult)}`,
      });
    } catch (error) {
      setUploadStatus({
        error: true,
        message: error instanceof ApiRequestError && error.status === 413
          ? "File too large (8 MB max)"
          : error instanceof Error ? error.message : "File upload failed",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleBulkImport = async () => {
    const blocks = bulkText
      .split(/\n---\n/)
      .map((b) => b.trim())
      .filter(Boolean);
    const documents = blocks.map((block) => {
      const lines = block.split("\n");
      const first = lines[0] || "";
      if (first.includes("|")) {
        const [title, ...rest] = first.split("|");
        return { title: title.trim(), text: [...rest, ...lines.slice(1)].join("\n").trim() };
      }
      return { title: lines.length > 1 ? first : undefined, text: lines.slice(1).join("\n").trim() || first };
    }).filter((d) => d.text);

    if (!documents.length) {
      toast.error("Add documents separated by --- or title|text per line");
      return;
    }
    setSaving(true);
    try {
      const result = await api.bulkImportKnowledge(workflowId, documents);
      setBulkText("");
      toast.success(`Queued import of ${result.document_count} documents`);
      const job = await pollJob(result.job_id);
      if (job.status === "completed") {
        await refresh();
        toast.success(`Imported ${String(job.result?.count ?? result.document_count)} documents`);
      } else {
        toast.error(job.error || "Import failed");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Bulk import failed");
    } finally {
      setSaving(false);
    }
  };

  const handleReindex = async () => {
    setReindexing(true);
    try {
      const result = await api.reindexKnowledge(workflowId);
      toast.success(`Queued reindex for ${result.count} documents`);
      const job = await pollJob(result.job_id);
      if (job.status === "completed") {
        await refresh();
        toast.success(`Reindexed ${String(job.result?.count ?? result.count)} documents`);
      } else {
        toast.error(job.error || "Reindex failed");
      }
    } catch {
      toast.error("Reindex failed");
    } finally {
      setReindexing(false);
    }
  };

  const handleDeleteDoc = async (id: string) => {
    try {
      await api.deleteKnowledge(workflowId, id);
      confirmOpenerRef.current = null;
      await queryClient.invalidateQueries({ queryKey: queryKeys.workflowKnowledge(workflowId) });
      toast.success("Document removed");
    } catch (error) {
      toast.error("Failed to delete document");
      throw error;
    }
  };

  const handleClearMemory = async (namespace?: string) => {
    try {
      await api.clearWorkflowMemory(workflowId, namespace);
      confirmOpenerRef.current = null;
      await refresh();
      toast.success(namespace ? `Cleared namespace "${namespace}"` : "Cleared all memory");
    } catch (error) {
      toast.error("Failed to clear memory");
      throw error;
    }
  };

  const memoryNamespaces = Object.keys(memory);
  const embeddedDocs = docs.filter((doc) => doc.has_embedding).length;
  const memoryKeyCount = memoryNamespaces.reduce(
    (total, ns) => total + Object.keys(memory[ns] || {}).length,
    0
  );

  return (
    <div className="space-y-6">
      <section ref={summaryRef} tabIndex={-1} aria-label="Workflow data summary">
        <InspectorSection
          title="Workflow data"
          action={
            <Button
              ref={refreshButtonRef}
              variant="ghost"
              size="icon-sm"
              onClick={refresh}
              disabled={loading}
              aria-label="Refresh workflow data"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </Button>
          }
        >
          <PanelStatGrid>
            <PanelStat label="Docs" value={docsLoadFailed ? "—" : docs.length} />
            <PanelStat label="Embedded" value={docsLoadFailed ? "—" : embeddedDocs} />
            <PanelStat label="Memory" value={memoryCountUnknown ? "—" : memoryKeyCount} />
          </PanelStatGrid>
        </InspectorSection>
      </section>

      <Card className="overflow-hidden p-0">
        <CardHeader className="bg-surface-input/80 shadow-sheen">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary-muted text-primary">
              <BookOpen className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <CardTitle>Knowledge base</CardTitle>
                {!docsLoadFailed && (
                  <Badge variant="outline" className="ml-auto px-2 py-0.5 text-2xs">
                    {docs.length} docs
                  </Badge>
                )}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                Indexed for this workflow. Shared libraries, chunking, and hybrid retrieval live on the{" "}
                <Link href="/knowledge" className="text-foreground underline-offset-2 hover:underline">
                  Knowledge
                </Link>{" "}
                page.
              </p>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {docsLoading && !docsLoadFailed ? (
            <LoadingState variant="list" label="Loading documents…" />
          ) : (
            <>
          {docsLoadFailed ? (
            <InlineQueryError
              message="Couldn't load knowledge documents"
              onRetry={() => void docsQuery.refetch({ cancelRefetch: false })}
            />
          ) : (
            <>
        <Button
          variant="outline"
          size="sm"
          className="w-full justify-center"
          onClick={handleReindex}
          disabled={reindexing || docs.length === 0}
          title={docs.length === 0 ? "Add a document first — there is nothing to reindex yet." : undefined}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${reindexing ? "animate-spin" : ""}`} />
          {reindexing ? "Reindexing…" : "Reindex embeddings"}
        </Button>

        {docs.length > 0 ? (
          <VirtualList
            items={mediaDocs}
            getItemKey={(doc) => doc.id}
            itemHeight={72}
            maxHeight={240}
            className="space-y-2"
            renderItem={(doc) => (
              <div className="group mb-2 rounded-lg border border-border bg-background px-3 py-2 transition-colors hover:border-primary/30 hover:bg-surface-hover">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-foreground">
                      <FileText className="h-3.5 w-3.5 shrink-0 text-muted" />
                      <span className="truncate">{doc.title || "Untitled"}</span>
                      {doc.source_name && (
                        <span className="max-w-[45%] shrink-0 truncate text-micro text-subtle">
                          {`· ${doc.source_name}${typeof doc.chunk_index === "number" ? `#${doc.chunk_index + 1}` : ""}`}
                        </span>
                      )}
                      {doc.has_embedding && (
                        <Badge variant="success" className="shrink-0 px-1.5 py-0 text-2xs">
                          embedded
                        </Badge>
                      )}
                        {doc.media_kind && (
                          <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-2xs">
                            {doc.media_kind === "image" ? "Gemini description" : "Gemini transcript"}
                          </Badge>
                        )}
                    </p>
                    <p className="mt-0.5 line-clamp-2 text-xs text-muted">{doc.text}</p>
                  </div>
                  <RowDeleteButton
                    aria-label={`Delete ${doc.title || "document"}`}
                    onClick={(event) => openConfirm(event.currentTarget, { type: "delete-doc", id: doc.id })}
                    className="shrink-0 p-0 [@media(hover:none)]:p-1.5 [&>svg]:size-3.5"
                  />
                </div>
              </div>
            )}
          />
        ) : (
          <EmptyState
            compact
            icon={BookOpen}
            title="No knowledge documents"
            description="Add a policy, FAQ, or source note and it will become retrievable by this workflow."
            className="border-dashed bg-background py-6"
          />
        )}
            </>
          )}

        <details className="group rounded-lg border border-dashed border-border bg-background/60">
          <summary className="focus-ring flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight
              className="h-3.5 w-3.5 shrink-0 text-muted transition-transform group-open:rotate-90"
              aria-hidden
            />
            <span>Add documents</span>
          </summary>
          <div className="space-y-2 border-t border-border p-3">
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-doc-title`} className="text-xs">
              Title
            </Label>
            <Input
              id={`${baseId}-doc-title`}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Refund policy"
              size="sm"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-doc-content`} className="text-xs">
              Content
            </Label>
            <Textarea
              id={`${baseId}-doc-content`}
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Document text for RAG retrieval…"
              className="text-xs"
            />
          </div>
          <Button size="sm" className="w-full" onClick={handleAddDoc} disabled={saving}>
            <Plus className="h-3.5 w-3.5" />
            {saving ? "Adding…" : "Add document"}
          </Button>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-doc-file`} className="text-xs">
              Upload a file
            </Label>
            <div className="flex items-center gap-2">
              <Input
                key={fileInputKey}
                id={`${baseId}-doc-file`}
                type="file"
                accept={DOCUMENT_ACCEPT}
                size="sm"
                onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                className="text-xs file:text-xs"
              />
              <Button
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={handleUploadDoc}
                disabled={!uploadFile || uploading || saving}
              >
                <Upload className="h-3.5 w-3.5" />
                {uploading ? "Uploading…" : "Upload file"}
              </Button>
            </div>
            <p className="text-2xs leading-4 text-subtle">
              PDF, DOCX, text, supported images/audio/video — up to 8 MB. Media is sent to the configured Gemini model and indexed only after it returns a description/transcript. Citation offsets refer to generated text.
            </p>
            {uploading && uploadFile && (
              <p role="status" className="text-xs text-muted">Processing media with Gemini and indexing searchable text…</p>
            )}
            {uploadStatus && (
              <p role={uploadStatus.error ? "alert" : "status"} className={`rounded-md border p-2 text-xs leading-4 ${uploadStatus.error ? "border-destructive/40 text-destructive" : "border-border text-muted"}`}>
                {uploadStatus.message}
              </p>
            )}
          </div>
          <div className="space-y-1 border-t border-border pt-3">
            <Label htmlFor={`${baseId}-bulk-import`} className="text-xs">
              Bulk import
            </Label>
            <Textarea
              id={`${baseId}-bulk-import`}
              rows={4}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
              placeholder={"FAQ|Refund policy text...\n---\nShipping|Delivery times..."}
              className="text-xs"
            />
            <Button size="sm" variant="outline" className="w-full" onClick={handleBulkImport} disabled={saving}>
              Import batch
            </Button>
          </div>
          </div>
        </details>
            </>
          )}
        </CardContent>
      </Card>

      <Card className="overflow-hidden p-0">
        <CardHeader className="bg-surface-input/80 shadow-sheen">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent-muted text-accent">
              <Brain className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <CardTitle>Persistent memory</CardTitle>
                <Badge variant="outline" className="ml-auto px-2 py-0.5 text-2xs">
                  {memoryCountUnknown ? "—" : memoryNamespaces.length} namespaces
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                Cross-run values from Memory Store nodes with persist enabled. Use{" "}
                <code className="rounded bg-background px-1 text-2xs">{`{{memory.ns.key}}`}</code>.
              </p>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {memoryLoading ? (
            <LoadingState variant="list" label="Loading memory…" />
          ) : memoryLoadFailed ? (
            <InlineQueryError
              message="Couldn't load persisted memory"
              onRetry={() => void memoryQuery.refetch({ cancelRefetch: false })}
            />
          ) : (
            <>
        {memoryNamespaces.length === 0 ? (
          <EmptyState
            compact
            icon={Brain}
            title="No persisted memory"
            description="Memory Store nodes will appear here after a run writes durable keys."
            className="border-dashed bg-background py-6"
          />
        ) : (
          <div className="max-h-48 space-y-2 overflow-y-auto">
            {memoryNamespaces.map((ns) => (
              <div key={ns} className="rounded-lg border border-border bg-background px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-medium text-foreground">{ns}</span>
                  <Badge variant="outline" className="px-1.5 py-0 text-2xs">
                    {Object.keys(memory[ns] || {}).length} keys
                  </Badge>
                  <button
                    type="button"
                    onClick={(event) => openConfirm(event.currentTarget, { type: "clear-memory", namespace: ns })}
                    className="text-2xs text-muted hover:text-destructive"
                  >
                    Clear
                  </button>
                </div>
                <dl className="mt-2 space-y-1">
                  {Object.entries(memory[ns] || {}).map(([key, value]) => (
                    <div key={key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-2 text-xs">
                      <dt className="truncate font-mono text-muted">{key}</dt>
                      <dd className="truncate text-foreground">{value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        )}

        {memoryNamespaces.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={(event) => openConfirm(event.currentTarget, { type: "clear-memory" })}
          >
            Clear all memory
          </Button>
        )}
            </>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
        onCloseAutoFocus={(event) => {
          const opener = confirmOpenerRef.current;
          confirmOpenerRef.current = null;
          const refreshButton = refreshButtonRef.current;
          const target = opener?.isConnected
            ? opener
            : refreshButton && !refreshButton.disabled
              ? refreshButton
              : summaryRef.current;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
        title={
          confirmAction?.type === "delete-doc"
            ? "Delete document?"
            : confirmAction?.namespace
              ? `Clear namespace "${confirmAction.namespace}"?`
              : "Clear all memory?"
        }
        description={
          confirmAction?.type === "delete-doc"
            ? "This permanently removes the document and its embeddings. This cannot be undone."
            : confirmAction?.namespace
              ? `All keys in "${confirmAction.namespace}" will be permanently cleared.`
              : "All persisted memory for this workflow will be permanently cleared."
        }
        confirmLabel={
          confirmAction?.type === "delete-doc" ? "Delete document" : "Clear"
        }
        loadingLabel={
          confirmAction?.type === "delete-doc" ? "Deleting document…" : "Clearing…"
        }
        variant="destructive"
        preserveConfirmFocus
        onConfirm={async () => {
          if (!confirmAction) return;
          if (confirmAction.type === "delete-doc") {
            await handleDeleteDoc(confirmAction.id);
          } else {
            await handleClearMemory(confirmAction.namespace);
          }
        }}
      />
    </div>
  );
}
