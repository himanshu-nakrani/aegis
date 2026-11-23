"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { dataTableApi } from "./data-table-api";
import type { DataTableSummary, TableNodeDataConfig } from "./types";

interface TableNodeInspectorSectionProps {
  nodeType: "table_upsert" | "table_lookup" | "table_delete";
  data: TableNodeDataConfig;
  workflowId?: string;
  fieldErrors?: Record<string, string>;
  onChange: (patch: Partial<TableNodeDataConfig> & Record<string, unknown>) => void;
}

export function TableNodeInspectorSection({
  nodeType,
  data,
  workflowId,
  fieldErrors = {},
  onChange,
}: TableNodeInspectorSectionProps) {
  const id = useId();
  const [tables, setTables] = useState<DataTableSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const serializedFields = Object.entries(data.tableFields || {})
    .map(([field, value]) => `${field}=${value}`)
    .join("\n");
  const [fieldsText, setFieldsText] = useState(serializedFields);

  useEffect(() => setFieldsText(serializedFields), [serializedFields]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    dataTableApi
      .list({ workflowId, limit: 100 })
      .then((result) => {
        if (!cancelled) setTables(result.items);
      })
      .catch((error: Error) => {
        if (!cancelled) setLoadError(error.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workflowId, reloadKey]);

  const value = data.tableId || tables.find((table) => table.name === data.tableName)?.id || "";
  return (
    <section className="space-y-3 rounded-lg border border-border bg-surface p-3" aria-label="Durable table configuration">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`${id}-table`}>Workflow table</Label>
          <Link href="/tables" className="text-xs underline underline-offset-2">
            Manage tables
          </Link>
        </div>
        <Select
          value={value || undefined}
          onValueChange={(next) => {
            const table = tables.find((item) => item.id === next);
            onChange({ tableId: next, tableName: table?.name });
          }}
          disabled={!workflowId || loading || tables.length === 0}
        >
          <SelectTrigger id={`${id}-table`} className="w-full">
            <SelectValue placeholder={loading ? "Loading tables…" : "Select a table"} />
          </SelectTrigger>
          <SelectContent>
            {tables.map((table) => (
              <SelectItem key={table.id} value={table.id}>
                {table.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {fieldErrors.tableId && <p className="text-xs text-destructive">{fieldErrors.tableId}</p>}
        {loadError && (
          <p className="text-xs text-destructive">
            Couldn&apos;t load tables.{" "}
            <button type="button" className="underline" onClick={() => setReloadKey((key) => key + 1)}>
              Retry
            </button>
          </p>
        )}
        {!loading && !loadError && tables.length === 0 && (
          <p className="form-hint">Create a table for this workflow before configuring this node.</p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${id}-key`}>Row key expression</Label>
        <Input
          id={`${id}-key`}
          className="font-mono text-xs"
          value={data.tableKey || ""}
          placeholder="{{input.id}}"
          onChange={(event) => onChange({ tableKey: event.target.value })}
        />
        {fieldErrors.tableKey && <p className="text-xs text-destructive">{fieldErrors.tableKey}</p>}
      </div>

      {nodeType === "table_upsert" && (
        <>
          <div className="space-y-2">
            <Label htmlFor={`${id}-fields`}>Fields (key=expression per line)</Label>
            <Textarea
              id={`${id}-fields`}
              className="font-mono text-xs"
              rows={5}
              value={fieldsText}
              placeholder={"name={{input.name}}\nstatus=active\nattempt={{input.attempt}}"}
              onChange={(event) => setFieldsText(event.target.value)}
              onBlur={() => {
                const fields: Record<string, string> = {};
                let invalid = false;
                for (const line of fieldsText.split("\n")) {
                  if (!line.trim()) continue;
                  const separator = line.indexOf("=");
                  if (separator <= 0 || !line.slice(0, separator).trim()) {
                    invalid = true;
                    continue;
                  }
                  fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
                }
                if (!invalid) onChange({ tableFields: fields });
              }}
            />
            <p className="form-hint">
              Values support {"{{input.field}}"} and {"{{steps.node_id.output}}"}. JSON values retain
              their types; other values are stored as strings. Blank lines are ignored.
            </p>
          </div>
          <label
            className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-surface-input px-3 py-2.5 transition-colors hover:border-border-strong"
            htmlFor={`${id}-merge`}
          >
            <input
              id={`${id}-merge`}
              type="checkbox"
              checked={Boolean(data.tableMerge)}
              onChange={(event) => onChange({ tableMerge: event.target.checked })}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-border-strong accent-[var(--primary)]"
            />
            <span className="min-w-0">
              <span className="block text-sm text-foreground">Merge with existing fields</span>
              <span className="mt-0.5 block text-xs text-muted">
                Off replaces the whole row; on keeps fields omitted above.
              </span>
            </span>
          </label>
        </>
      )}
    </section>
  );
}
