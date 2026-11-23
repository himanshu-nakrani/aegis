import { Database, Search, Trash2 } from "lucide-react";

/**
 * Spread-friendly canvas definitions. The shared registry can add these as
 * ordinary data nodes and append TABLE_NODE_LINT_RULES to its lint rules.
 */
export const TABLE_NODE_DEFINITIONS = [
  {
    type: "table_upsert" as const,
    label: "Table Upsert",
    category: "data" as const,
    description: "Create or update a durable keyed row",
    icon: Database,
    defaultData: {
      label: "Table Upsert",
      nodeType: "table_upsert",
      tableId: "",
      tableKey: "{{input.id}}",
      tableFields: { value: "{{last_output}}" },
      tableMerge: false,
    },
    accentKey: "data" as const,
    supportsExpressions: true,
    outputKind: "json" as const,
  },
  {
    type: "table_lookup" as const,
    label: "Table Lookup",
    category: "data" as const,
    description: "Read a durable keyed row",
    icon: Search,
    defaultData: {
      label: "Table Lookup",
      nodeType: "table_lookup",
      tableId: "",
      tableKey: "{{input.id}}",
    },
    accentKey: "data" as const,
    supportsExpressions: true,
    outputKind: "json" as const,
  },
  {
    type: "table_delete" as const,
    label: "Table Delete",
    category: "data" as const,
    description: "Delete a durable keyed row",
    icon: Trash2,
    defaultData: {
      label: "Table Delete",
      nodeType: "table_delete",
      tableId: "",
      tableKey: "{{input.id}}",
    },
    accentKey: "data" as const,
    supportsExpressions: true,
    outputKind: "json" as const,
  },
];

export const TABLE_NODE_HELP = {
  help:
    "Reads or changes a workflow-owned durable table by a rendered row key. Rows survive runs and restarts. Upsert returns {stored, created, row}; lookup returns {found, row}; delete returns {deleted}.",
};

export const TABLE_NODE_LINT_RULES = [
  {
    field: "tableId",
    label: "table",
    missing: (data: { tableId?: string; tableName?: string }) =>
      !(data.tableId || data.tableName || "").trim(),
  },
  {
    field: "tableKey",
    label: "row key expression",
    missing: (data: { tableKey?: string }) => !(data.tableKey || "").trim(),
  },
];
