"use client";

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Page } from "@/components/layout/Page";
import { PageHeader } from "@/components/ui/page-header";
import { SectionCard } from "@/components/ui/section-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { InlineQueryError } from "@/components/ui/inline-error";
import { LoadingState } from "@/components/ui/loading-state";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  api,
  type KnowledgeBase,
  type KnowledgeQueryHit,
  type KnowledgeQueryResult,
  type KnowledgeSettings,
  type KnowledgeSource,
} from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { authHeaders } from "@/lib/auth";
import type { KnowledgeRevision } from "@/lib/knowledge-source-api";

import { KnowledgeSources } from "@/components/knowledge/KnowledgeSources";
import { DOCUMENT_ACCEPT, MEDIA_ACCEPT, ingestionSummary, sourceProcessing } from "@/components/knowledge/media-upload";
type MediaStatus = {
  media_kind?: string | null;
  processing?: string | null;
  processing_model?: string | null;
  truncated?: boolean;
};

type SourceWithProcessing = KnowledgeSource & Partial<MediaStatus>;
type HitWithMedia = KnowledgeQueryHit & Partial<MediaStatus> & {
  source_mime?: string | null;
};
type CitationWithRank = HitWithMedia & { rank?: number; document_id?: string | null };
type QueryResultWithMedia = Omit<KnowledgeQueryResult, "results" | "citations"> & {
  results: HitWithMedia[];
  citations: CitationWithRank[];
};
type RevisionQueryResult = QueryResultWithMedia & {
  revision_id?: string;
  content_hash?: string;
  access_generation?: number;
  scope_kind?: string;
  scope_id?: string | null;
};

const EMPTY_SETTINGS: KnowledgeSettings = {
  chunk_strategy: "sentence",
  chunk_size: 800,
  chunk_overlap: 120,
  retrieval_method: "hybrid",
  rrf_k: 60,
  reranker: "none",
  rerank_candidates: 20,
  top_k: 5,
  min_score: null,
  query_rewrite: "none",

};

function isMediaFile(file: File): boolean {
  return file.type.startsWith("image/") || file.type.startsWith("audio/") || file.type.startsWith("video/") ||
    /\.(png|jpe?g|webp|hei[cf]|wav|mp3|aiff?|aac|ogg|flac|mp4|mpe?g|mov|avi|flv|mpg|webm|wmv|3gp)$/i.test(file.name);
}

function mediaBadge(hit: { source_mime?: string | null }): string | null {
  const kind = hit.source_mime?.split("/", 1)[0];
  return kind === "image" || kind === "audio" || kind === "video" ? kind : null;
}

function chunkLabel(count: number): string {
  return `${count} chunk${count === 1 ? "" : "s"}`;
}

function splitTags(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

export default function KnowledgePage() {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeBase | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [settings, setSettings] = useState<KnowledgeSettings>(EMPTY_SETTINGS);
  const [ingestMode, setIngestMode] = useState<"paste" | "file" | "url">("paste");
  const [fileCategory, setFileCategory] = useState<"all" | "document" | "media">("all");
  const [fileType, setFileType] = useState("");
  const [docTitle, setDocTitle] = useState("");
  const [docText, setDocText] = useState("");
  const [docUrl, setDocUrl] = useState("");
  const [docFile, setDocFile] = useState<File | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [docTags, setDocTags] = useState("");
  const [ingestStatus, setIngestStatus] = useState<{ error: boolean; message: string } | null>(null);
  const [queryText, setQueryText] = useState("");
  const [queryTags, setQueryTags] = useState("");
  const [queryMethod, setQueryMethod] = useState("saved");
  const [queryResult, setQueryResult] = useState<RevisionQueryResult | null>(null);
  const [queryRevisionId, setQueryRevisionId] = useState("latest");
  const [queryError, setQueryError] = useState("");
  const [capabilities, setCapabilities] = useState<{ multimodal: boolean; model: string; message: string } | null>(null);

  const basesQuery = useQuery({
    queryKey: queryKeys.knowledgeBases,
    queryFn: () => api.listKnowledgeBases(),
  });
  const bases = useMemo(() => basesQuery.data ?? [], [basesQuery.data]);
  const selected = bases.find((base) => base.id === selectedId) ?? null;

  const documentsQuery = useQuery({

    queryKey: queryKeys.knowledgeDocuments(selectedId ?? ""),
    queryFn: () => api.listKnowledgeSources(selectedId!),
    enabled: !!selectedId,
  });
  const documents: SourceWithProcessing[] = documentsQuery.data ?? [];
  const revisionsQuery = useQuery({
    queryKey: ["knowledge-immutable-revisions", selectedId ?? ""],
    queryFn: () => api.listKnowledgeRevisions(selectedId!),
    enabled: !!selectedId,
  });
  const revisions = useMemo(() => revisionsQuery.data?.items ?? [], [revisionsQuery.data]);

  useEffect(() => {
    void fetch(`${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000"}/api/knowledge/capabilities`, {
      headers: authHeaders(),
    }).then(async (response) => {
      if (!response.ok) throw new Error("Capabilities unavailable");
      return response.json();
    }).then(setCapabilities).catch(() => setCapabilities(null));
  }, []);

  useEffect(() => {
    if (!bases.length) {
      if (!basesQuery.isFetching) setSelectedId(null);
      return;
    }
    if (!selectedId) {
      setSelectedId(bases[0].id);
      return;
    }
    // A create can select an id before the list refetch includes it.
    if (!bases.some((base) => base.id === selectedId) && !basesQuery.isFetching) {
      setSelectedId(bases[0].id);
    }
  }, [bases, selectedId, basesQuery.isFetching]);

  useEffect(() => {
    if (!selected) return;
    setName(selected.name);
    setDescription(selected.description ?? "");
    setSettings({ ...EMPTY_SETTINGS, ...selected.settings });
    setQueryResult(null);
    // Reload the form when the saved library changes, not on every chunk-count refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selected?.updated_at]);
  useEffect(() => {
    if (queryRevisionId !== "latest" && !revisions.some((revision) => revision.id === queryRevisionId)) {
      setQueryRevisionId("latest");
    }
  }, [queryRevisionId, revisions]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.knowledgeBases });
    if (selectedId) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.knowledgeDocuments(selectedId),
      });
    }
  };

  const createMutation = useMutation({
    mutationFn: () => api.createKnowledgeBase({ name: newName.trim() }),
    onSuccess: (base) => {
      toast.success(`Library "${base.name}" created`);
      setNewName("");
      setSelectedId(base.id);
      invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const saveMutation = useMutation({
    mutationFn: () =>
      api.updateKnowledgeBase(selectedId!, {
        name: name.trim(),
        description,
        settings: {
          ...settings,
          min_score: settings.min_score,
        },
      }),
    onSuccess: () => {
      toast.success("Library saved");
      invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteKnowledgeBase(id),
    onSuccess: () => {
      toast.success("Library deleted");
      setDeleteTarget(null);
      setSelectedId(null);
      invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const ingestMutation = useMutation({
    mutationFn: async () => {
      const tags = splitTags(docTags);
      if (ingestMode === "paste") {
        return api.addKnowledgeText(selectedId!, {
          title: docTitle.trim() || undefined,
          text: docText,
          tags,
        });
      }
      if (ingestMode === "url") {
        return api.addKnowledgeUrl(selectedId!, {
          url: docUrl.trim(),
          title: docTitle.trim() || undefined,
          tags,
        });
      }
      if (!docFile) throw new Error("Choose a file");
      if (isMediaFile(docFile) && capabilities?.multimodal === false) {
        throw new Error(capabilities.message);
      }
      return api.uploadKnowledgeBaseDocument(
        selectedId!,
        docFile,
        docTitle.trim() || undefined,
        tags.join(",")
      );
    },
    onSuccess: (result) => {
      setIngestStatus({
        error: false,
        message: `Added ${result.chunks_created} searchable chunks. ${ingestionSummary(result as MediaStatus)}`,
      });
      setDocText("");
      setDocUrl("");
      setDocFile(null);
      setFileInputKey((key) => key + 1);
      setDocTitle("");
      invalidate();
    },
    onError: (error) => setIngestStatus({ error: true, message: error.message }),
  });

  const deleteSourceMutation = useMutation({
    mutationFn: (sourceId: string) => api.deleteKnowledgeSource(selectedId!, sourceId),
    onSuccess: (result) => {
      toast.success(`Removed ${result.deleted_chunks} chunk${result.deleted_chunks === 1 ? "" : "s"}`);
      invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const reindexMutation = useMutation({
    mutationFn: () => api.reindexKnowledgeBase(selectedId!),
    onSuccess: (result) => {
      toast.success(`Reindexed ${result.reindexed} chunk${result.reindexed === 1 ? "" : "s"}`);
      invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const queryMutation = useMutation({
    mutationFn: (): Promise<RevisionQueryResult> => {
      const payload = {
        query: queryText.trim(),
        settings,
        tags: splitTags(queryTags),
        ...(queryMethod !== "saved" ? { method: queryMethod } : {}),
      };
      return queryRevisionId === "latest"
        ? api.queryKnowledgeBase(selectedId!, payload)
        : api.queryKnowledgeRevision(selectedId!, queryRevisionId, payload);
    },
    onSuccess: (result) => {
      setQueryResult(result);
      setQueryError("");
    },
    onError: (error) => setQueryError(error.message),
  });

  const patchSettings = (patch: Partial<KnowledgeSettings>) =>
    setSettings((current) => ({ ...current, ...patch }));

  return (
    <Page>
      <PageHeader
        title="Knowledge"
        description="Manage reusable libraries, add sources, and test retrieval."
      />

      {basesQuery.isError && (
        <InlineQueryError
          message="Couldn't load libraries"
          detail={basesQuery.error.message}
          onRetry={() => void basesQuery.refetch()}
        />
      )}

      {basesQuery.isLoading && bases.length === 0 ? (
        <div className="border-y border-border py-6">
          <LoadingState variant="inline" label="Loading libraries…" />
        </div>
      ) : bases.length === 0 ? (
        <section
          aria-labelledby="knowledge-empty-title"
          className="grid max-w-4xl gap-8 border-y border-border py-8 sm:grid-cols-[minmax(0,1fr)_minmax(260px,0.85fr)] sm:items-start"
        >
          <div className="max-w-lg space-y-2">
            <h2 id="knowledge-empty-title" className="text-xl font-semibold tracking-tight text-foreground">
              Create your first library
            </h2>
            <p className="text-sm leading-6 text-muted">
              Keep shared source material in one place, then check how workflows retrieve it.
            </p>
          </div>
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (newName.trim() && !createMutation.isPending) createMutation.mutate();
            }}
          >
            <Label htmlFor="kb-new-name">Library name</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="kb-new-name"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="e.g. Product docs"
              />
              <Button
                type="submit"
                size="sm"
                className="w-full sm:w-auto"
                disabled={!newName.trim() || createMutation.isPending}
              >
                {createMutation.isPending ? "Creating…" : "Create library"}
              </Button>
            </div>
          </form>
        </section>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[248px_minmax(0,1fr)]">
          <aside className="min-w-0 border-b border-border pb-4 lg:border-b-0 lg:border-r lg:pr-5">
            <div className="mb-1 text-sm font-semibold text-foreground">Libraries</div>
            <p className="text-xs leading-5 text-muted">Choose one to manage sources and retrieval.</p>
            <nav aria-label="Knowledge libraries" className="mt-3">
              <ul className="space-y-1">
                {bases.map((base) => (
                  <li key={base.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(base.id)}
                      aria-current={base.id === selectedId ? "page" : undefined}
                      className={`w-full min-w-0 rounded-md px-2 py-2 text-left text-sm ${
                        base.id === selectedId
                          ? "bg-surface-input text-foreground"
                          : "text-muted hover:bg-surface-hover hover:text-foreground"
                      }`}
                    >
                      <span className="block truncate font-medium">{base.name}</span>
                      <span className="font-mono text-2xs tabular-nums text-muted">
                        {chunkLabel(base.chunk_count)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
            <details key={selectedId ?? "new-library"} className="group mt-4 border-t border-border pt-3">
              <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-2 rounded-md py-1 text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
                <span>New library</span>
                <ChevronDown className="h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
              </summary>
              <form
                className="mt-3 space-y-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (newName.trim() && !createMutation.isPending) createMutation.mutate();
                }}
              >
                <Label htmlFor="kb-new-name">Library name</Label>
                <div className="flex flex-col gap-2">
                  <Input
                    id="kb-new-name"
                    value={newName}
                    onChange={(event) => setNewName(event.target.value)}
                    placeholder="e.g. Product docs"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    className="w-full sm:w-fit"
                    disabled={!newName.trim() || createMutation.isPending}
                  >
                    {createMutation.isPending ? "Creating…" : "Create library"}
                  </Button>
                </div>
              </form>
            </details>
          </aside>

          {!selected ? (
            <p className="py-8 text-sm text-muted">Select a library to manage its sources and search settings.</p>
          ) : (
          <div className="space-y-5">
            <section
              aria-labelledby="knowledge-library-title"
              className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-start sm:justify-between"
            >
              <div className="min-w-0 space-y-1">
                <h2 id="knowledge-library-title" className="break-words text-xl font-semibold tracking-tight text-foreground">
                  {selected.name}
                </h2>
                <p className="text-sm text-muted">
                  {chunkLabel(selected.chunk_count)} · shared across workflows
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={reindexMutation.isPending || selected.chunk_count === 0}
                    onClick={() => reindexMutation.mutate()}
                  >
                    <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${reindexMutation.isPending ? "animate-spin" : ""}`} />
                    Reindex
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setDeleteTarget(selected)}>
                    <Trash2 className="mr-1.5 h-3.5 w-3.5" /> Delete
                  </Button>
              </div>
            </section>
            <details className="group border-b border-border pb-4">
              <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-3 rounded-md py-2 text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
                <span>Library settings</span>
                <span className="ml-auto text-right text-xs font-normal text-muted">Chunking for new sources · retrieval for searches</span>
                <ChevronDown className="h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
              </summary>
              <div className="pt-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="kb-name">Name</Label>
                    <Input id="kb-name" value={name} onChange={(e) => setName(e.target.value)} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="kb-description">Description</Label>
                    <Input
                      id="kb-description"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </div>
                </div>
                <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="kb-strategy">Chunk strategy</Label>
                    <Select
                      value={settings.chunk_strategy}
                      onValueChange={(value) =>
                        patchSettings({ chunk_strategy: value as KnowledgeSettings["chunk_strategy"] })
                      }
                    >
                      <SelectTrigger id="kb-strategy" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="sentence">Sentence</SelectItem>
                        <SelectItem value="paragraph">Paragraph</SelectItem>
                        <SelectItem value="fixed">Fixed window</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="kb-method">Retrieval method</Label>
                    <Select
                      value={settings.retrieval_method}
                      onValueChange={(value) =>
                        patchSettings({
                          retrieval_method: value as KnowledgeSettings["retrieval_method"],
                        })
                      }
                    >
                      <SelectTrigger id="kb-method" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="hybrid">Hybrid (RRF)</SelectItem>
                        <SelectItem value="embedding">Embedding</SelectItem>
                        <SelectItem value="bm25">BM25</SelectItem>
                        <SelectItem value="tfidf">TF-IDF</SelectItem>
                        <SelectItem value="keyword">Keyword</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                    <div className="space-y-2">
                      <Label htmlFor="kb-size">Chunk size</Label>
                      <Input
                        id="kb-size"
                        type="number"
                        min={200}
                        max={4000}
                        value={settings.chunk_size}
                        onChange={(e) => patchSettings({ chunk_size: Number(e.target.value) })}
                      />
                    </div>
                  <div className="space-y-2">
                    <Label htmlFor="kb-overlap">Overlap</Label>
                    <Input
                      id="kb-overlap"
                      type="number"
                      min={0}
                      value={settings.chunk_overlap}
                      onChange={(e) => patchSettings({ chunk_overlap: Number(e.target.value) })}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="kb-topk">Top results</Label>
                    <Input
                      id="kb-topk"
                      type="number"
                      min={1}
                      max={20}
                      value={settings.top_k}
                      onChange={(e) => patchSettings({ top_k: Number(e.target.value) })}
                    />
                  </div>
                </div>
                <details className="group mt-5 rounded-md border border-border bg-surface-input p-3">
                  <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-2 rounded-md text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
                    <span>Advanced retrieval settings</span>
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
                  </summary>
                  <div className="mt-3 space-y-3 border-t border-border pt-3">
                    <p className="text-xs leading-5 text-muted">
                      Reindex refreshes embeddings for chunks already stored. Minimum score uses the score returned by the selected method. Hybrid scores are small reciprocal-rank values. If no model key is available, query rewriting and reranking keep the original query and order.
                    </p>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor="kb-min">Minimum score</Label>
                        <Input
                          id="kb-min"
                          type="number"
                          min={0}
                          step="0.01"
                          value={settings.min_score ?? ""}
                          placeholder="No filter"
                          onChange={(e) =>
                            patchSettings({
                              min_score: e.target.value === "" ? null : Number(e.target.value),
                            })
                          }
                        />
                      </div>
                      {settings.retrieval_method === "hybrid" && (
                        <div className="space-y-2">
                          <Label htmlFor="kb-rrf">RRF k</Label>
                          <Input
                            id="kb-rrf"
                            type="number"
                            min={1}
                            max={200}
                            value={settings.rrf_k}
                            onChange={(e) => patchSettings({ rrf_k: Number(e.target.value) })}
                          />
                        </div>
                      )}
                      <div className="space-y-2">
                        <Label htmlFor="kb-rewrite">Query rewriting</Label>
                        <Select
                          value={settings.query_rewrite}
                          onValueChange={(value) =>
                            patchSettings({ query_rewrite: value as KnowledgeSettings["query_rewrite"] })
                          }
                        >
                          <SelectTrigger id="kb-rewrite" className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">None</SelectItem>
                            <SelectItem value="llm">LLM rewrite</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="kb-rerank">Reranking</Label>
                        <Select
                          value={settings.reranker}
                          onValueChange={(value) =>
                            patchSettings({ reranker: value as KnowledgeSettings["reranker"] })
                          }
                        >
                          <SelectTrigger id="kb-rerank" className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">None</SelectItem>
                            <SelectItem value="llm">LLM rerank</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {settings.reranker === "llm" && (
                        <div className="space-y-2">
                          <Label htmlFor="kb-candidates">Rerank candidates</Label>
                          <Input
                            id="kb-candidates"
                            type="number"
                            min={1}
                            max={50}
                            value={settings.rerank_candidates}
                            onChange={(e) => patchSettings({ rerank_candidates: Number(e.target.value) })}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </details>
                <Button
                  type="button"
                  className="mt-5 w-full sm:w-fit"
                  size="sm"
                  disabled={!name.trim() || saveMutation.isPending}
                  onClick={() => saveMutation.mutate()}
                >
                  {saveMutation.isPending ? "Saving…" : "Save settings"}
                </Button>
              </div>
            </details>

            <SectionCard
              title="Sources"
              description="Add text, documents, images, audio, or video up to 8 MB. Media is sent to Gemini only when media support is configured."
            >
              <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
                <div className="min-w-0">
                  <div role="group" aria-label="Source type" className="flex flex-wrap gap-2">
                    {(["paste", "file", "url"] as const).map((mode) => (
                      <Button
                        key={mode}
                        type="button"
                        size="sm"
                        variant={ingestMode === mode ? "outline" : "ghost"}
                        aria-pressed={ingestMode === mode}
                        onClick={() => setIngestMode(mode)}
                      >
                        {mode === "paste" ? "Paste text" : mode === "file" ? "Upload file" : "Public URL"}
                      </Button>
                    ))}
                  </div>
                  <div className="mt-4 grid gap-4">
                    {ingestMode === "paste" && (
                      <div className="space-y-2">
                        <Label htmlFor="doc-text">Document text</Label>
                        <Textarea
                          id="doc-text"
                          rows={6}
                          value={docText}
                          onChange={(e) => setDocText(e.target.value)}
                        />
                      </div>
                    )}
                    {ingestMode === "file" && (
                      <div className="space-y-3">
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="space-y-2">
                            <Label htmlFor="file-category">Source category</Label>
                            <Select value={fileCategory} onValueChange={(value) => {
                              const category = value as typeof fileCategory;
                              setFileCategory(category);
                              setFileType("");
                              setDocFile(null);
                              setFileInputKey((key) => key + 1);
                            }}>
                              <SelectTrigger id="file-category"><SelectValue /></SelectTrigger>
                              <SelectContent>
                                <SelectItem value="all">Documents or media</SelectItem>
                                <SelectItem value="document">Text document</SelectItem>
                                <SelectItem value="media">Image, audio, or video</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="space-y-2">
                            <Label htmlFor="file-type">File format</Label>
                            <Select value={fileType} onValueChange={(value) => {
                              setFileType(value);
                              setDocFile(null);
                              setFileInputKey((key) => key + 1);
                            }}>
                              <SelectTrigger id="file-type"><SelectValue placeholder="Any supported format" /></SelectTrigger>
                              <SelectContent>
                                <SelectItem value="all">Any supported format</SelectItem>
                                {fileCategory !== "media" && <>
                                  <SelectItem value="pdf">PDF (.pdf)</SelectItem>
                                  <SelectItem value="docx">DOCX (.docx)</SelectItem>
                                  <SelectItem value="markdown">Markdown (.md, .markdown)</SelectItem>
                                  <SelectItem value="text">Plain text (.txt)</SelectItem>
                                </>}
                                {fileCategory !== "document" && <>
                                  <SelectItem value="image">Images (JPEG, PNG, WEBP, HEIC/HEIF)</SelectItem>
                                  <SelectItem value="audio">Audio (WAV, MP3, AIFF, AAC, OGG, FLAC)</SelectItem>
                                  <SelectItem value="video">Video (MP4, MPEG, MOV, AVI, FLV, MPG, WEBM, WMV, 3GPP)</SelectItem>
                                </>}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                        <Label htmlFor="doc-file">Choose file</Label>
                        <Input
                          key={fileInputKey}
                          id="doc-file"
                          type="file"
                          accept={fileType === "all" || !fileType ? (fileCategory === "media" ? MEDIA_ACCEPT : DOCUMENT_ACCEPT) :
                            fileType === "image" ? ".png,.jpg,.jpeg,.webp,.heic,.heif" :
                            fileType === "audio" ? ".wav,.mp3,.aif,.aiff,.aac,.ogg,.flac" :
                            fileType === "video" ? ".mp4,.mpeg,.mov,.avi,.flv,.mpg,.webm,.wmv,.3gp" :
                            fileType === "markdown" ? ".md,.markdown,text/markdown" : `.${fileType}`}
                          aria-describedby="doc-file-help"
                          onChange={(e) => setDocFile(e.target.files?.[0] ?? null)}
                        />
                        <p id="doc-file-help" className="text-xs leading-5 text-muted">
                          All uploads are limited to 8 MB. PDFs stop at 200 pages. Media becomes a Gemini-generated description/transcript, then searchable chunks.
                        </p>
                        {capabilities && (
                          <p className={`rounded-md border p-2 text-xs leading-5 ${capabilities.multimodal ? "border-border text-muted" : "border-warning/40 text-warning"}`}>
                            {capabilities.message}{capabilities.multimodal ? ` Model: ${capabilities.model}. Uploaded media leaves this deployment for model processing.` : ""}
                          </p>
                        )}
                      </div>
                    )}
                    {ingestMode === "url" && (
                      <div className="space-y-2">
                        <Label htmlFor="doc-url">Public URL</Label>
                        <Input
                          id="doc-url"
                          value={docUrl}
                          onChange={(e) => setDocUrl(e.target.value)}
                          placeholder="https://example.com/guide"
                        />
                      </div>
                    )}
                    <details className="group rounded-md border border-border bg-surface-input p-3">
                      <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-2 rounded-md text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
                        <span>Optional title and tags</span>
                        <ChevronDown className="h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
                      </summary>
                      <div className="mt-3 grid gap-4 border-t border-border pt-3 sm:grid-cols-2">
                        <div className="space-y-2">
                          <Label htmlFor="doc-title">Title</Label>
                          <Input
                            id="doc-title"
                            value={docTitle}
                            onChange={(e) => setDocTitle(e.target.value)}
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="doc-tags">Tags</Label>
                          <Input
                            id="doc-tags"
                            value={docTags}
                            onChange={(e) => setDocTags(e.target.value)}
                            placeholder="support, billing"
                          />
                        </div>
                        <p className="text-xs leading-5 text-muted sm:col-span-2">
                          Tags are stored in lowercase, up to 12 per document. A tag filter matches only chunks that have every requested tag.
                        </p>
                      </div>
                    </details>
                    <Button
                      type="button"
                      size="sm"
                      className="w-full sm:w-fit"
                      disabled={ingestMutation.isPending}
                      onClick={() => ingestMutation.mutate()}
                    >
                      {ingestMutation.isPending ? "Adding…" : "Add source"}
                    </Button>
                    {ingestMutation.isPending && (
                      <p role="status" className="text-xs text-muted">
                        {ingestMode === "file" && docFile && isMediaFile(docFile)
                          ? "Processing with Gemini, generating searchable text, chunking, and indexing. This can take a while for audio/video."
                          : "Extracting, chunking, and indexing…"}
                      </p>
                    )}
                    {ingestStatus && (
                      <p role={ingestStatus.error ? "alert" : "status"} className={`rounded-md border p-3 text-xs leading-5 ${ingestStatus.error ? "border-destructive/40 text-destructive" : "border-border text-muted"}`}>
                        {ingestStatus.message}
                      </p>
                    )}
                  </div>
                </div>

                <div className="min-w-0 border-t border-border pt-5 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0">
                  <div className="mb-4 border-b border-border pb-3">
                    <h3 className="text-sm font-semibold text-foreground">Stored documents</h3>
                    <p className="mt-1 text-xs text-muted">
                      {chunkLabel(selected.chunk_count)} stored · searches stop at 5,000 chunks
                    </p>
                  </div>
              {documentsQuery.isLoading ? (
                    <LoadingState variant="inline" label="Loading documents…" />
                  ) : documentsQuery.isError ? (
                    <InlineQueryError
                      message="Couldn't load documents"
                      detail={documentsQuery.error.message}
                      onRetry={() => void documentsQuery.refetch()}
                    />
                  ) : documents.length === 0 ? (
                    <EmptyState compact title="No documents yet" description="Add a source above to make this library searchable." />
                  ) : (
                    <ul className="divide-y divide-border">
                      {documents.map((doc) => (
                        <li key={doc.source_document_id} className="flex items-start justify-between gap-3 py-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{doc.title || doc.source_name || "Untitled"}</p>
                            <p className="mt-1 text-xs text-muted">
                              {chunkLabel(doc.chunk_count)}
                              {doc.tags.length ? ` · Tags: ${doc.tags.join(", ")}` : ""}
                            </p>
                            <p className="mt-1 text-xs text-muted">
                              {doc.source_mime || "Source"} · {sourceProcessing(doc)}
                            </p>
                            {doc.source_url && (
                              <details className="mt-1">
                                <summary className="focus-ring w-fit cursor-pointer rounded-sm text-xs text-subtle hover:text-foreground">
                                  Source URL
                                </summary>
                                <p className="mt-1 break-all text-xs text-muted">{doc.source_url}</p>
                              </details>
                            )}
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Remove ${doc.title || "document"}`}
                            onClick={() => deleteSourceMutation.mutate(doc.source_document_id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </li>
                      ))}
                      </ul>
                    )}
                </div>
              </div>
            </SectionCard>

            <KnowledgeSources knowledgeBaseId={selected.id} />

            <details className="group border-y border-border">
              <summary className="focus-ring flex cursor-pointer list-none flex-col items-start justify-between gap-2 rounded-md py-3 sm:flex-row sm:items-center [&::-webkit-details-marker]:hidden">
                <span className="text-sm font-semibold text-foreground">Search this library</span>
                <span className="flex min-w-0 items-center gap-2 text-xs text-muted">
                  Search with the current settings, including unsaved changes.
                  <ChevronDown className="h-4 w-4 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
                </span>
              </summary>
              <div className="max-w-3xl space-y-4 pb-5 pt-2">
                <div className="space-y-2">
                  <Label htmlFor="kb-query">Query</Label>
                  <Textarea
                    id="kb-query"
                    rows={3}
                    value={queryText}
                    onChange={(e) => setQueryText(e.target.value)}
                  />
                </div>
                <details className="group rounded-md border border-border bg-surface-input p-3">
                  <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-2 rounded-md text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
                    <span>Query options</span>
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
                  </summary>
                  <div className="mt-3 border-t border-border pt-3">
                    <p className="text-xs leading-5 text-muted">
                      Searches stop at 5,000 chunks. A required tag filter matches only chunks that have every listed tag.
                    </p>
                    <div className="mt-3 grid gap-4 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor="query-method">Retrieval method</Label>
                        <Select value={queryMethod} onValueChange={setQueryMethod}>
                          <SelectTrigger id="query-method" className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="saved">Use library settings</SelectItem>
                            <SelectItem value="hybrid">Hybrid</SelectItem>
                            <SelectItem value="embedding">Embedding</SelectItem>
                            <SelectItem value="bm25">BM25</SelectItem>
                            <SelectItem value="tfidf">TF-IDF</SelectItem>
                            <SelectItem value="keyword">Keyword</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="query-tags">Require all tags</Label>
                        <Input
                          id="query-tags"
                          value={queryTags}
                          onChange={(e) => setQueryTags(e.target.value)}
                          placeholder="support, billing"
                        />
                      </div>
                    </div>
                    <div className="sm:col-span-2">
                      <Label htmlFor="query-revision">Content revision</Label>
                      <Select value={queryRevisionId} onValueChange={setQueryRevisionId}>
                        <SelectTrigger id="query-revision" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="latest">Current library</SelectItem>
                          {revisions.map((revision: KnowledgeRevision) => (
                            <SelectItem key={revision.id} value={revision.id}>
                              Revision {revision.sequence} · {revision.active ? "active" : "historical"} · {revision.access_status}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="mt-1 text-xs leading-5 text-muted">
                        {revisionsQuery.isLoading
                          ? "Loading sealed revisions…"
                          : revisionsQuery.isError
                            ? `Couldn't load revisions: ${revisionsQuery.error.message}`
                            : queryRevisionId === "latest"
                              ? "Search current indexed documents."
                              : "Search only the sealed revision; current documents and staging changes are excluded."}
                      </p>
                    </div>
                  </div>
                </details>
                <Button
                  type="button"
                  size="sm"
                  className="w-full sm:w-fit"
                  disabled={!queryText.trim() || queryMutation.isPending}
                  onClick={() => queryMutation.mutate()}
                >
                  {queryMutation.isPending ? "Searching…" : "Search"}
                </Button>
                {queryError && (
                  <p role="alert" className="rounded-md border border-destructive/40 p-3 text-xs text-destructive">{queryError}</p>
                )}
                {queryResult && (
                  <div className="space-y-3 border-t border-border pt-4">
                    <details className="group rounded-md border border-border bg-surface-input p-3">
                      <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-2 rounded-md text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
                        <span>Retrieval details</span>
                        <ChevronDown className="h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
                      </summary>
                      <p className="mt-3 border-t border-border pt-3 text-xs leading-5 text-muted">
                        {queryResult.method} · rewrite {queryResult.rewrite.applied ? "applied" : "skipped"}
                        {queryResult.rewrite.reason ? ` (${queryResult.rewrite.reason})` : ""} · rerank{" "}
                        {queryResult.rerank.applied ? "applied" : "skipped"}
                        {queryResult.rerank.reason ? ` (${queryResult.rerank.reason})` : ""}
                        {(() => {
                          const revisionResult = queryResult as RevisionQueryResult;
                          return revisionResult.revision_id ? (
                            <span>
                              {" "}· revision {revisions.find((revision) => revision.id === revisionResult.revision_id)?.sequence ?? revisionResult.revision_id}
                              {revisionResult.content_hash ? ` · content hash ${revisionResult.content_hash}` : ""}
                              {typeof revisionResult.access_generation === "number" ? ` · access generation ${revisionResult.access_generation}` : ""}
                              {revisionResult.scope_kind ? ` · scope ${revisionResult.scope_kind}${revisionResult.scope_id ? ` ${revisionResult.scope_id}` : ""}` : ""}
                            </span>
                          ) : null;
                        })()}
                      </p>
                    </details>
                    {queryResult.results.length === 0 ? (
                      <p className="text-sm text-muted">No chunks passed the score filter.</p>
                    ) : (
                      <ul className="space-y-2">
                        {queryResult.results.map((hit, index) => {
                          const citation = queryResult.citations.find((item) => item.document_id && item.document_id === hit.id);
                          const mediaKind = mediaBadge(hit);
                          return (
                            <li key={hit.id ?? index} className="rounded-md border border-border p-3">
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <p className="truncate text-sm font-medium">
                                    {citation?.rank ? `[${citation.rank}] ` : ""}{hit.title || hit.source_name || "Chunk"}
                                  </p>
                                  <p className="mt-1 text-xs text-muted">
                                    {hit.source_name || "Untitled source"}
                                    {hit.source_mime ? ` · ${hit.source_mime}` : ""}
                                    {mediaKind ? ` · ${mediaKind === "image" ? "Gemini description" : "Gemini transcript + description"}` : ""}
                                  </p>
                                </div>
                                <span className="font-mono text-xs tabular-nums text-muted">
                                  {hit.score == null ? "—" : hit.score.toFixed(4)}
                                </span>
                              </div>
                              <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-muted">{hit.text}</p>
                              <p className="mt-2 text-2xs text-subtle">
                                Chunk {(hit.chunk_index ?? 0) + 1}
                                {typeof hit.char_start === "number" && typeof hit.char_end === "number"
                                  ? ` · generated/extracted text chars ${hit.char_start}–${hit.char_end}`
                                  : ""}
                                {mediaKind ? " · offsets are text positions, not media timestamps" : ""}
                              </p>
                              {hit.source_url && (
                                <a href={hit.source_url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-xs text-foreground underline-offset-2 hover:underline">
                                  Open source
                                </a>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            </details>
          </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="Delete library"
        description="Documents in this library are removed. Workflow knowledge bases are left as they are."
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={() => {
          if (deleteTarget) return deleteMutation.mutateAsync(deleteTarget.id);
        }}
      />
    </Page>
  );
}
