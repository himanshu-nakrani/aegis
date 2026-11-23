export interface DataTableSummary {
  id: string;
  workflow_id: string;
  workflow_name: string;
  name: string;
  description: string | null;
  row_count: number;
  created_at: string | null;
  updated_at: string | null;
}

export type DataTableDetail = DataTableSummary;

export interface DataTableListResponse {
  items: DataTableSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface DataTableRow {
  id: string;
  table_id: string;
  key: string;
  data: Record<string, unknown>;
  created_at: string | null;
  updated_at: string | null;
}

export interface DataTableRowListResponse {
  items: DataTableRow[];
  total: number;
  limit: number;
  offset: number;
}

export interface TableFieldsConfig {
  [field: string]: string;
}

/** Additive keys consumed by table_* nodes in NodeData. */
export interface TableNodeDataConfig {
  tableId?: string;
  tableName?: string;
  tableKey?: string;
  tableFields?: TableFieldsConfig;
  tableMerge?: boolean;
}
