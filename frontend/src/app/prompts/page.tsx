"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown } from "lucide-react";
import { toast } from "sonner";

import { Page } from "@/components/layout/Page";
import { PageHeader } from "@/components/ui/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { InlineQueryError } from "@/components/ui/inline-error";
import { LoadingState } from "@/components/ui/loading-state";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { api, type PromptDetail, type PromptSummary } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { formatRelativeTime } from "@/lib/format-date";
import { cn } from "@/lib/utils";

type VersionDraft = { template: string };

// eslint-disable-next-line no-control-regex -- Match Python str.strip(), which also treats U+001C–U+001F as whitespace.
const BLANK_TEMPLATE = new RegExp("^[\\p{White_Space}\\u001c-\\u001f]*$", "u");

export default function PromptsPage() {
  const queryClient = useQueryClient();
  const editorRef = useRef<HTMLElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const newPromptButtonRef = useRef<HTMLButtonElement>(null);
  const deletePendingRef = useRef(false);
  const createInteractionRef = useRef(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creatingPrompt, setCreatingPrompt] = useState(false);
  const [newName, setNewName] = useState("");
  const [newTemplate, setNewTemplate] = useState("");
  const [versionDraft, setVersionDraft] = useState<VersionDraft | null>(null);
  // P7b: delete is gated behind a confirm — bound agent nodes fall back to
  // their inline instruction on delete, which the user must see.
  const [deleteTarget, setDeleteTarget] = useState<PromptDetail | null>(null);

  const promptsQuery = useQuery({
    queryKey: queryKeys.prompts,
    queryFn: () => api.listPrompts(),
  });
  const detailQuery = useQuery({
    queryKey: queryKeys.prompt(selectedId ?? ""),
    queryFn: () => api.getPrompt(selectedId!),
    enabled: !!selectedId,
  });

  const invalidate = (promptId = selectedId) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.prompts });
    if (promptId) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prompt(promptId) });
    }
  };

  const createMutation = useMutation({
    mutationFn: ({ name, template }: { name: string; template: string; interaction: number }) =>
      api.createPrompt({ name: name.trim(), template }),
    onSuccess: (prompt, { name, template, interaction }) => {
      toast.success(`Prompt "${prompt.name}" created`);
      void queryClient.invalidateQueries({ queryKey: queryKeys.prompts });
      if (interaction !== createInteractionRef.current) {
        setNewName((current) => (current === name ? "" : current));
        setNewTemplate((current) => (current === template ? "" : current));
        return;
      }
      setNewName("");
      setNewTemplate("");
      setSelectedId(prompt.id);
      setCreatingPrompt(false);
      setVersionDraft(null);
    },
    onError: (error) => toast.error(error.message),
  });
  const isSavingCreateForm =
    createMutation.isPending &&
    createMutation.variables.interaction === createInteractionRef.current;

  const versionMutation = useMutation({
    mutationFn: ({ promptId, template }: {
      promptId: string;
      template: string;
      draft: VersionDraft | null;
    }) => api.createPromptVersion(promptId, { template }),
    onSuccess: (version, { promptId, draft }) => {
      toast.success(`Version ${version.version} is now current`);
      setVersionDraft((current) => (current === draft ? null : current));
      invalidate(promptId);
    },
    onError: (error) => toast.error(error.message),
  });

  const rollbackMutation = useMutation({
    mutationFn: ({ promptId, version }: {
      promptId: string;
      version: number;
      draft: VersionDraft | null;
    }) => api.rollbackPromptVersion(promptId, version),
    onSuccess: (updated, { promptId, draft }) => {
      toast.success("Rolled back");
      queryClient.setQueryData(queryKeys.prompt(promptId), updated);
      setVersionDraft((current) => (current === draft ? null : current));
      invalidate(promptId);
    },
    onError: (error) => toast.error(error.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deletePrompt(id),
    onSuccess: (_, id) => {
      toast.success("Prompt deleted");
      queryClient.setQueryData<PromptSummary[]>(queryKeys.prompts, (current) =>
        current?.filter((prompt) => prompt.id !== id),
      );
      setDeleteTarget(null);
      setSelectedId(null);
      invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const detail: PromptDetail | undefined = detailQuery.data;
  const prompts = promptsQuery.data ?? [];
  const showInitialCreate =
    !promptsQuery.isLoading &&
    !promptsQuery.isError &&
    prompts.length === 0 &&
    !selectedId;
  const currentVersion = detail
    ? detail.versions.find((version) => version.version === detail.current_version)
    : undefined;
  const editorTemplate = versionDraft?.template ?? currentVersion?.template ?? "";
  const isEditorTemplateBlank = BLANK_TEMPLATE.test(editorTemplate);
  const olderVersions = detail
    ? detail.versions.filter((version) => version.version !== detail.current_version)
    : [];

  const goToEditor = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus({ preventScroll: true });
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    editor.scrollIntoView({ behavior: reduceMotion ? "instant" : "smooth", block: "start" });
  };

  return (
    <Page>
      <PageHeader
        title="Prompts"
        description="Versioned prompts for agent nodes and model testing."
      />

      <div
        className={
          showInitialCreate
            ? "border-t border-border pt-6"
            : "grid gap-8 border-t border-border pt-6 xl:grid-cols-[minmax(15rem,0.75fr)_minmax(0,2fr)]"
        }
      >
        {!showInitialCreate && (
          <aside className="min-w-0" aria-labelledby="prompt-registry-heading">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
            <h2 id="prompt-registry-heading" className="text-sm font-semibold text-foreground">
              Registry
            </h2>
            <Button
              ref={newPromptButtonRef}
              variant="outline"
              size="sm"
              onClick={() => {
                setCreatingPrompt(true);
              }}
            >
              New prompt
            </Button>
          </div>

          {promptsQuery.isError && (
            <div className="py-3">
              <InlineQueryError
                message="Couldn't load prompts"
                detail={promptsQuery.error.message}
                onRetry={() => void promptsQuery.refetch()}
              />
            </div>
          )}
          {promptsQuery.isLoading ? (
            <div className="py-8">
              <LoadingState label="Loading prompts…" />
            </div>
          ) : promptsQuery.isError && !promptsQuery.data ? null : prompts.length === 0 ? (
            <p className="py-4 text-sm text-muted">No prompts yet.</p>
          ) : (
            <ul className="divide-y divide-border">
              {prompts.map((prompt) => {
                const isSelected = !creatingPrompt && selectedId === prompt.id;
                return (
                  <li
                    key={prompt.id}
                    className={
                      isSelected
                        ? "grid grid-cols-[minmax(0,1fr)_auto] items-center bg-surface-input"
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => {
                        if (isSelected) return;
                        createInteractionRef.current += 1;
                        setSelectedId(prompt.id);
                        setCreatingPrompt(false);
                        setVersionDraft(null);
                      }}
                      className={
                        "focus-ring w-full border-l-2 px-3 py-3 text-left transition-colors hover:bg-surface-input " +
                        (isSelected ? "border-foreground" : "border-transparent")
                      }
                    >
                      <span className="block truncate text-sm font-medium text-foreground">
                        {prompt.name}
                      </span>
                      <span className="mt-1 block text-xs leading-5 text-muted">
                        v{prompt.current_version} · {prompt.version_count} version
                        {prompt.version_count === 1 ? "" : "s"} ·{" "}
                        {prompt.updated_at ? formatRelativeTime(prompt.updated_at) : "—"}
                      </span>
                    </button>
                    {isSelected && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mr-2 min-h-11 md:hidden"
                        aria-controls="prompt-editor"
                        onClick={goToEditor}
                      >
                        Go to editor <ArrowDown aria-hidden="true" />
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          </aside>
        )}

        <section
          id="prompt-editor"
          ref={editorRef}
          tabIndex={-1}
          aria-label={detail && !creatingPrompt ? `Prompt editor: ${detail.name}` : "Prompt editor"}
          className={cn(
            "focus-ring min-w-0 scroll-mt-14 pt-6 xl:pl-8 xl:pt-0",
            !showInitialCreate && "border-t border-border xl:border-l xl:border-t-0",
          )}
        >
          {creatingPrompt || showInitialCreate ? (
            <div className="max-w-3xl">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
                <div>
                  <h2 className="text-lg font-semibold tracking-tight text-foreground">
                    {showInitialCreate ? "Create your first prompt" : "New prompt"}
                  </h2>
                  {!showInitialCreate && (
                    <p className="mt-1 text-sm text-muted">
                      Create a reusable prompt template.
                    </p>
                  )}
                </div>
                {!showInitialCreate && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      createInteractionRef.current += 1;
                      setCreatingPrompt(false);
                    }}
                  >
                    Cancel
                  </Button>
                )}
              </div>
              <div className="mt-6 space-y-5">
                <div className="space-y-2">
                  <Label htmlFor="prompt-name">Name</Label>
                  <Input
                    id="prompt-name"
                    value={newName}
                    readOnly={isSavingCreateForm}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="support-triage"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="prompt-template">Template</Label>
                  <Textarea
                    id="prompt-template"
                    rows={12}
                    className="font-mono text-sm leading-6"
                    value={newTemplate}
                    readOnly={isSavingCreateForm}
                    onChange={(e) => setNewTemplate(e.target.value)}
                    placeholder="You are a triage assistant. Classify: {{input}}"
                  />
                </div>
                <Button
                  onClick={() => createMutation.mutate({
                    name: newName,
                    template: newTemplate,
                    interaction: createInteractionRef.current,
                  })}
                  disabled={
                    !newName.trim() ||
                    !newTemplate.trim() ||
                    createMutation.isPending
                  }
                >
                  {isSavingCreateForm ? "Creating…" : "Create prompt"}
                </Button>
              </div>
            </div>
          ) : selectedId && detailQuery.isLoading ? (
            <div className="py-10">
              <LoadingState label="Loading prompt…" />
            </div>
          ) : selectedId && detailQuery.isError && !detail ? (
            <InlineQueryError
              message="Couldn't load prompt versions"
              detail={detailQuery.error.message}
              onRetry={() => void detailQuery.refetch()}
            />
          ) : !detail ? (
            <div className="max-w-xl py-2">
              <h2 className="text-lg font-semibold tracking-tight text-foreground">
                Prompt editor
              </h2>
              <p className="mt-2 text-sm leading-6 text-muted">
                Select a prompt from the registry or create one to edit its template and
                version history.
              </p>
            </div>
          ) : (
            <div className="min-w-0">
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
                <div className="min-w-0">
                  <h2 className="break-words text-lg font-semibold tracking-tight text-foreground">
                    {detail.name}
                  </h2>
                  <p className="mt-1 text-sm text-muted">
                    Current version · v{detail.current_version}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button asChild variant="outline" size="sm">
                    <Link href={"/playground?prompt=" + detail.id}>Open in Playground</Link>
                  </Button>
                  <Button
                    ref={deleteButtonRef}
                    variant="ghost"
                    size="sm"
                    onClick={() => setDeleteTarget(detail)}
                    disabled={deleteMutation.isPending}
                  >
                    Delete
                  </Button>
                </div>
              </div>

              {detailQuery.isError && (
                <div className="mt-4">
                  <InlineQueryError
                    message="Couldn't refresh prompt versions"
                    detail={detailQuery.error.message}
                    onRetry={() => void detailQuery.refetch()}
                  />
                </div>
              )}

              <div className="mt-6 max-w-4xl space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="new-prompt-version">Template</Label>
                  <Textarea
                    id="new-prompt-version"
                    rows={14}
                    className="font-mono text-sm leading-6 aria-[invalid=true]:border-destructive"
                    value={editorTemplate}
                    onChange={(e) => setVersionDraft({ template: e.target.value })}
                    aria-invalid={isEditorTemplateBlank || undefined}
                    aria-describedby={isEditorTemplateBlank ? "new-prompt-version-error" : undefined}
                  />
                  {isEditorTemplateBlank && (
                    <p id="new-prompt-version-error" role="alert" className="text-xs text-destructive">
                      Enter a template before publishing.
                    </p>
                  )}
                </div>
                {currentVersion &&
                  (currentVersion.variables.length > 0 || currentVersion.notes) && (
                    <div className="space-y-1 text-xs leading-5 text-muted">
                      {currentVersion.variables.length > 0 && (
                        <p>Current variables: {currentVersion.variables.join(", ")}</p>
                      )}
                      {currentVersion.notes && <p>{currentVersion.notes}</p>}
                    </div>
                  )}
                <div className="flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
                  <p className="form-hint">
                    Publishing makes this the current version. Pinned nodes keep their
                    selected version.
                  </p>
                  <Button
                    className="w-full sm:w-auto"
                    onClick={() => {
                      if (isEditorTemplateBlank) return;
                      versionMutation.mutate({
                        promptId: detail.id,
                        template: editorTemplate,
                        draft: versionDraft,
                      });
                    }}
                    disabled={isEditorTemplateBlank || versionMutation.isPending}
                  >
                    Publish version {detail.versions.length + 1}
                  </Button>
                </div>
              </div>

              {olderVersions.length > 0 && (
                <details className="mt-8 max-w-4xl border-t border-border">
                  <summary className="focus-ring cursor-pointer py-4 text-sm font-medium text-foreground">
                    Version history
                    <span className="ml-2 font-normal text-muted">
                      {olderVersions.length} older
                    </span>
                  </summary>
                  <ul className="divide-y divide-border border-t border-border">
                    {olderVersions.map((version) => (
                      <li key={version.version} className="py-4">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <h3 className="text-sm font-medium text-foreground">
                            Version {version.version}
                          </h3>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              rollbackMutation.mutate({
                                promptId: detail.id,
                                version: version.version,
                                draft: versionDraft,
                              })
                            }
                            disabled={rollbackMutation.isPending}
                          >
                            Restore this version
                          </Button>
                        </div>
                        <pre className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-muted">
                          {version.template}
                        </pre>
                        {version.variables.length > 0 && (
                          <p className="mt-2 text-xs text-muted">
                            Variables: {version.variables.join(", ")}
                          </p>
                        )}
                        {version.notes && (
                          <p className="mt-2 text-xs italic text-muted">{version.notes}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletePendingRef.current) setDeleteTarget(null);
        }}
        onCloseAutoFocus={(event) => {
          const trigger = deleteButtonRef.current;
          const target = trigger && !trigger.disabled
            ? trigger
            : newPromptButtonRef.current ??
              editorRef.current?.querySelector<HTMLInputElement>("#prompt-name");
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
        title={'Delete prompt "' + (deleteTarget?.name ?? "") + '"?'}
        description="Agent nodes bound to this prompt (promptRef) will fall back to their inline instruction. The delete is not reversible."
        confirmLabel="Delete prompt"
        loadingLabel="Deleting…"
        variant="destructive"
        preserveConfirmFocus
        onConfirm={async () => {
          deletePendingRef.current = true;
          try {
            await deleteMutation.mutateAsync(deleteTarget!.id);
          } finally {
            deletePendingRef.current = false;
          }
        }}
      />
    </Page>
  );
}
