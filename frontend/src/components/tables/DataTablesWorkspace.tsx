"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Plus, RefreshCw, TableProperties, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Page } from "@/components/layout/Page";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineQueryError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingState } from "@/components/ui/loading-state";
import { PageHeader } from "@/components/ui/page-header";
import { SectionCard } from "@/components/ui/section-card";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import { dataTableApi } from "./data-table-api";
import type { DataTableRow, DataTableSummary } from "./types";

const PAGE_SIZE = 25;
const TABLE_PAGE_SIZE = 50;
const TABLE_LIST_KEY = ["data-tables"] as const;
const TABLE_ROWS_KEY = ["data-table-rows"] as const;

function prettyData(data: Record<string, unknown>): string {
  return JSON.stringify(data, null, 2);
}

export function DataTablesWorkspace() {
  const queryClient = useQueryClient();
  const [workflowId, setWorkflowId] = useState("all");
  const [tableSearch, setTableSearch] = useState("");
  const [selectedOverride, setSelectedOverride] = useState<string | null>(null);
  const [newTableName, setNewTableName] = useState("");
  const [newTableWorkflow, setNewTableWorkflow] = useState<string | null>(null);
  const [newTableDescription, setNewTableDescription] = useState("");
  const [tableOverride, setTableOverride] = useState<{ id: string; name: string; description: string } | null>(null);
  const [rowSearch, setRowSearch] = useState("");
  const [filterField, setFilterField] = useState("");
  const [filterValue, setFilterValue] = useState("");
  const [page, setPage] = useState(0);
  const [draftKey, setDraftKey] = useState("");
  const [draftData, setDraftData] = useState("{}");
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [deleteTable, setDeleteTable] = useState<DataTableSummary | null>(null);
  const [deleteRow, setDeleteRow] = useState<DataTableRow | null>(null);

  const workflowsQuery = useQuery({ queryKey: ["workflows"], queryFn: () => api.listWorkflows() });
  const workflows = workflowsQuery.data ?? [];
  const effectiveNewTableWorkflow = newTableWorkflow ?? workflows[0]?.id ?? "";
  const tablesQuery = useQuery({
    queryKey: [...TABLE_LIST_KEY, workflowId, tableSearch],
    queryFn: () => dataTableApi.list({ workflowId: workflowId === "all" ? undefined : workflowId, search: tableSearch.trim() || undefined, limit: TABLE_PAGE_SIZE }),
  });
  const tables = tablesQuery.data?.items ?? [];
  const selectedTable = tables.find((table) => table.id === selectedOverride) ?? tables[0] ?? null;
  const selectedId = selectedTable?.id ?? null;
  const tableName = tableOverride?.id === selectedId ? tableOverride.name : selectedTable?.name ?? "";
  const description = tableOverride?.id === selectedId ? tableOverride.description : selectedTable?.description ?? "";
  const filterConfig = useMemo(() => {
    if (!filterField.trim()) return { filters: undefined, error: null };
    let value: unknown = filterValue;
    if (filterValue.trim()) {
      try { value = JSON.parse(filterValue); } catch { value = filterValue; }
    }
    if (typeof value === "object" && value !== null) return { filters: undefined, error: "Filter values must be JSON scalars" };
    return { filters: { [filterField.trim()]: value as string | number | boolean | null }, error: null };
  }, [filterField, filterValue]);
  const rowsQuery = useQuery({
    queryKey: [...TABLE_ROWS_KEY, selectedId, rowSearch, filterField, filterValue, page],
    enabled: Boolean(selectedId) && !filterConfig.error,
    queryFn: () => dataTableApi.listRows(selectedId!, {
      search: rowSearch.trim() || undefined,
      filters: filterConfig.filters,
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    }),
  });
  const rows = rowsQuery.data?.items ?? [];
  const total = rowsQuery.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const effectivePage = Math.min(page, pageCount - 1);
  const selectedRow = rows.find((row) => row.id === selectedRowId) ?? null;

  const resetRow = () => { setSelectedRowId(null); setDraftKey(""); setDraftData("{}"); };
  const selectTable = (table: DataTableSummary | null) => {
    setSelectedOverride(table?.id ?? null); setTableOverride(null); setPage(0); resetRow();
  };
  const selectRow = (row: DataTableRow) => { setSelectedRowId(row.id); setDraftKey(row.key); setDraftData(prettyData(row.data)); };
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: TABLE_LIST_KEY });
    void queryClient.invalidateQueries({ queryKey: TABLE_ROWS_KEY });
  };
  const saveTableMutation = useMutation({
    mutationFn: async () => dataTableApi.update(selectedTable!.id, { name: tableName.trim(), description: description.trim() || null }),
    onSuccess: () => { toast.success("Table saved"); setTableOverride(null); invalidate(); },
    onError: (error: Error) => toast.error(error.message),
  });
  const newTableMutation = useMutation({
    mutationFn: async () => {
      if (!effectiveNewTableWorkflow) throw new Error("Choose an owning workflow");
      return dataTableApi.create({ workflow_id: effectiveNewTableWorkflow, name: newTableName.trim(), description: newTableDescription.trim() || null });
    },
    onSuccess: (table) => { toast.success(`Table "${table.name}" created`); selectTable(table); setNewTableName(""); setNewTableDescription(""); invalidate(); },
    onError: (error: Error) => toast.error(error.message),
  });
  const saveRowMutation = useMutation({
    mutationFn: async () => {
      const data: unknown = JSON.parse(draftData);
      if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("Row data must be a JSON object");
      if (!draftKey.trim()) throw new Error("Row key is required");
      return selectedRow
        ? dataTableApi.updateRow(selectedId!, selectedRow.id, data as Record<string, unknown>)
        : dataTableApi.upsertRow(selectedId!, { key: draftKey, data: data as Record<string, unknown> });
    },
    onSuccess: (row) => { toast.success(selectedRow ? "Row saved" : "Row upserted"); selectRow(row); invalidate(); },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <Page>
      <PageHeader title="Tables" description="Durable keyed JSON rows owned by a workflow. Table nodes read and write the same data across runs and restarts." actions={<Button variant="outline" onClick={() => void tablesQuery.refetch()} disabled={tablesQuery.isFetching}><RefreshCw className={`h-4 w-4 ${tablesQuery.isFetching ? "animate-spin" : ""}`} />Refresh</Button>} />
      <div className="grid gap-6 xl:grid-cols-[320px_minmax(0,1fr)]">
        <SectionCard title="Workflow tables" description={`${tablesQuery.data?.total ?? 0} tables`} flush>
          <div className="space-y-3 border-b border-border p-4">
            <Select value={workflowId} onValueChange={(value) => { setWorkflowId(value); selectTable(null); }}><SelectTrigger aria-label="Filter tables by workflow" className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All workflows</SelectItem>{workflows.map((workflow) => <SelectItem key={workflow.id} value={workflow.id}>{workflow.name}</SelectItem>)}</SelectContent></Select>
            <Input value={tableSearch} onChange={(event) => { setTableSearch(event.target.value); selectTable(null); }} placeholder="Filter tables…" aria-label="Filter tables" />
          </div>
          {tablesQuery.isError && <div className="p-4"><InlineQueryError message="Couldn't load tables" detail={tablesQuery.error.message} onRetry={() => void tablesQuery.refetch()} /></div>}
          {tablesQuery.isLoading ? <LoadingState variant="inline" label="Loading tables…" /> : !tablesQuery.isError && tables.length === 0 ? <div className="p-4"><EmptyState compact icon={TableProperties} title="No tables yet" description="Create one below to start storing durable rows." /></div> : <ul className="max-h-[540px] divide-y divide-border overflow-y-auto">{tables.map((table) => <li key={table.id}><button type="button" onClick={() => selectTable(table)} className={`w-full px-4 py-3 text-left transition-colors hover:bg-surface-hover ${table.id === selectedId ? "bg-surface-input" : ""}`}><span className="flex items-center justify-between gap-3"><span className="truncate text-sm font-medium">{table.name}</span><span className="shrink-0 text-xs tabular-nums text-muted">{table.row_count} rows</span></span><span className="mt-1 block truncate text-xs text-muted">{table.workflow_name}</span></button></li>)}</ul>}
          <div className="space-y-3 border-t border-border p-4"><h3 className="text-xs font-medium">New table</h3><div className="space-y-1.5"><Label htmlFor="new-table-workflow">Owning workflow</Label><Select value={effectiveNewTableWorkflow} onValueChange={setNewTableWorkflow}><SelectTrigger id="new-table-workflow" className="w-full"><SelectValue placeholder="Choose a workflow" /></SelectTrigger><SelectContent>{workflows.map((workflow) => <SelectItem key={workflow.id} value={workflow.id}>{workflow.name}</SelectItem>)}</SelectContent></Select></div><Input value={newTableName} onChange={(event) => setNewTableName(event.target.value)} placeholder="Table name" aria-label="New table name" maxLength={128} /><Input value={newTableDescription} onChange={(event) => setNewTableDescription(event.target.value)} placeholder="Description (optional)" aria-label="New table description" maxLength={2000} /><Button className="w-full" onClick={() => newTableMutation.mutate()} disabled={newTableMutation.isPending || !newTableName.trim() || !effectiveNewTableWorkflow}><Plus className="h-4 w-4" /> Create table</Button></div>
        </SectionCard>
        <div className="min-w-0 space-y-6">{selectedTable ? <>
          <SectionCard title={selectedTable.name} description={`Owned by ${selectedTable.workflow_name} · ${selectedTable.row_count} rows`} actions={<Button variant="outline" size="sm" onClick={() => setDeleteTable(selectedTable)}><Trash2 className="h-4 w-4" /> Delete table</Button>}>
            <div className="grid gap-3 sm:grid-cols-2"><div className="space-y-1.5"><Label htmlFor="table-name">Name</Label><Input id="table-name" value={tableName} onChange={(event) => setTableOverride({ id: selectedId!, name: event.target.value, description })} maxLength={128} /></div><div className="space-y-1.5"><Label htmlFor="table-description">Description</Label><Input id="table-description" value={description} onChange={(event) => setTableOverride({ id: selectedId!, name: tableName, description: event.target.value })} maxLength={2000} /></div></div>
            <div className="mt-3 flex items-center justify-between gap-3"><p className="text-xs text-muted">Node reference: <code>{selectedTable.id}</code></p><Button size="sm" onClick={() => saveTableMutation.mutate()} disabled={saveTableMutation.isPending || !tableName.trim()}>Save table</Button></div>
          </SectionCard>
          <SectionCard title="Rows" description="Filter by key or JSON content, then inspect and edit a durable row.">
            <div className="mb-4 grid gap-3 md:grid-cols-3"><Input value={rowSearch} onChange={(event) => { setRowSearch(event.target.value); resetRow(); setPage(0); }} placeholder="Search key or JSON…" aria-label="Search rows" /><Input value={filterField} onChange={(event) => { setFilterField(event.target.value); resetRow(); setPage(0); }} placeholder="Exact field (optional)" aria-label="Exact filter field" /><Input value={filterValue} onChange={(event) => { setFilterValue(event.target.value); resetRow(); setPage(0); }} placeholder='Value, e.g. "active" or 3' aria-label="Exact filter value" /></div>
            {filterConfig.error && <p className="mb-3 text-xs text-destructive">{filterConfig.error}</p>}{rowsQuery.isError && <InlineQueryError message="Couldn't load rows" detail={rowsQuery.error.message} onRetry={() => void rowsQuery.refetch()} />}
            {!rowsQuery.isLoading && !filterConfig.error && !rowsQuery.isError && <>
              {rows.length === 0 && <p className="mb-4 rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted">No rows match this view. Create the first row below.</p>}
              <div className="grid gap-4 lg:grid-cols-[minmax(180px,0.8fr)_minmax(0,1.2fr)]"><div className="max-h-[420px] overflow-y-auto rounded-md border border-border">{rows.map((row) => <button key={row.id} type="button" onClick={() => selectRow(row)} className={`block w-full border-b border-border px-3 py-2.5 text-left last:border-b-0 hover:bg-surface-hover ${selectedRowId === row.id ? "bg-surface-input" : ""}`}><span className="block truncate font-mono text-xs">{row.key}</span><span className="mt-1 block truncate text-2xs text-muted">{JSON.stringify(row.data)}</span></button>)}</div><div className="space-y-3"><div className="flex items-end justify-between gap-2"><div className="min-w-0 flex-1 space-y-1.5"><Label htmlFor="row-key">{selectedRow ? "Row key (immutable)" : "New row key"}</Label><Input id="row-key" className="font-mono text-xs" value={draftKey} onChange={(event) => setDraftKey(event.target.value)} disabled={Boolean(selectedRow)} maxLength={256} /></div>{selectedRow && <div className="flex gap-2"><Button variant="outline" size="sm" onClick={resetRow}>New row</Button><Button variant="outline" size="sm" aria-label="Delete selected row" onClick={() => setDeleteRow(selectedRow)}><Trash2 className="h-4 w-4" /></Button></div>}</div><div className="space-y-1.5"><Label htmlFor="row-data">Row JSON</Label><Textarea id="row-data" className="min-h-[250px] font-mono text-xs" value={draftData} onChange={(event) => setDraftData(event.target.value)} spellCheck={false} /></div><Button size="sm" onClick={() => saveRowMutation.mutate()} disabled={saveRowMutation.isPending || !draftKey.trim()}>{selectedRow ? "Save row JSON" : "Upsert row"}</Button></div></div>
            </>}
            <div className="mt-4 flex items-center justify-between border-t border-border pt-3 text-xs text-muted"><span>{total} rows · page {effectivePage + 1} of {pageCount}</span><div className="flex gap-2"><Button variant="outline" size="icon" aria-label="Previous page" disabled={effectivePage === 0} onClick={() => { resetRow(); setPage(Math.max(0, effectivePage - 1)); }}><ChevronLeft className="h-4 w-4" /></Button><Button variant="outline" size="icon" aria-label="Next page" disabled={effectivePage + 1 >= pageCount} onClick={() => { resetRow(); setPage(effectivePage + 1); }}><ChevronRight className="h-4 w-4" /></Button></div></div>
          </SectionCard>
        </> : <EmptyState icon={TableProperties} title="Select or create a table" description="Tables are scoped to an owned workflow. Once selected, you can inspect and edit all of its rows here." />}</div>
      </div>
      <ConfirmDialog open={Boolean(deleteTable)} onOpenChange={(open) => { if (!open) setDeleteTable(null); }} title={`Delete ${deleteTable?.name ?? "table"}?`} description="This permanently deletes the table and all of its rows. Canvas nodes referencing it will fail until reconfigured." confirmLabel="Delete table" loadingLabel="Deleting…" variant="destructive" onConfirm={async () => { try { await dataTableApi.remove(deleteTable!.id); selectTable(null); invalidate(); toast.success("Table deleted"); } catch (error) { toast.error((error as Error).message); throw error; } }} />
      <ConfirmDialog open={Boolean(deleteRow)} onOpenChange={(open) => { if (!open) setDeleteRow(null); }} title={`Delete row ${deleteRow?.key ?? ""}?`} description="This permanently removes the keyed row from durable storage." confirmLabel="Delete row" variant="destructive" onConfirm={async () => { try { await dataTableApi.removeRow(selectedId!, deleteRow!.id); resetRow(); invalidate(); toast.success("Row deleted"); } catch (error) { toast.error((error as Error).message); throw error; } }} />
    </Page>
  );
}
