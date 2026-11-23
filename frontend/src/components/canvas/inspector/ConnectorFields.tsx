"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ExpressionTextarea } from "@/components/canvas/inspector/ExpressionTextarea";
import type {
  ConnectorCredential,
  GraphQLConnectorData,
  NotionConnectorData,
  NotionOperation,
} from "@/lib/connectors";
import { isOAuthCredential } from "@/lib/connectors";
import { cn } from "@/lib/utils";

interface ConnectorFieldsProps {
  data: GraphQLConnectorData | NotionConnectorData;
  /** Existing credentials from the inspector. Filtering accepts only generic OAuth. */
  credentials: ConnectorCredential[];
  onChange: (patch: Record<string, unknown>) => void;
  fieldId: (name: string) => string;
  fieldErrors?: Record<string, string>;
}

function FieldError({ message }: { message?: string }) {
  return message ? <p className="text-xs text-destructive">{message}</p> : null;
}

/** Fields rendered alongside the existing integration credential selector. */
export function ConnectorFields({
  data,
  onChange,
  fieldId,
  fieldErrors = {},
}: ConnectorFieldsProps) {
  if (data.integrationType === "graphql") {
    return <GraphQLFields data={data} onChange={onChange} fieldId={fieldId} fieldErrors={fieldErrors} />;
  }
  return <NotionFields data={data} onChange={onChange} fieldId={fieldId} fieldErrors={fieldErrors} />;
}

function GraphQLFields({
  data,
  onChange,
  fieldId,
  fieldErrors,
}: {
  data: GraphQLConnectorData;
  onChange: (patch: Record<string, unknown>) => void;
  fieldId: (name: string) => string;
  fieldErrors: Record<string, string>;
}) {
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor={fieldId("graphql-url")} required>GraphQL endpoint</Label>
        <Input
          id={fieldId("graphql-url")}
          type="url"
          value={data.graphqlUrl || ""}
          onChange={(event) => onChange({ graphqlUrl: event.target.value })}
          placeholder="https://api.example.com/graphql"
          className={cn("font-mono text-xs", fieldErrors.graphqlUrl && "border-destructive")}
        />
        <FieldError message={fieldErrors.graphqlUrl} />
        <p className="form-hint">Only public HTTP(S) targets are allowed; redirects are validated.</p>
      </div>
      <div className="space-y-2">
        <Label htmlFor={fieldId("graphql-query")} required>Query or mutation</Label>
        <ExpressionTextarea
          id={fieldId("graphql-query")}
          rows={8}
          value={data.graphqlQuery || ""}
          onChange={(event) => onChange({ graphqlQuery: event.target.value })}
          className={cn("font-mono text-xs", fieldErrors.graphqlQuery && "border-destructive")}
        />
        <FieldError message={fieldErrors.graphqlQuery} />
      </div>
      <div className="space-y-2">
        <Label htmlFor={fieldId("graphql-variables")}>Variables (JSON object)</Label>
        <ExpressionTextarea
          id={fieldId("graphql-variables")}
          rows={4}
          value={data.graphqlVariables || "{}"}
          onChange={(event) => onChange({ graphqlVariables: event.target.value })}
          className="font-mono text-xs"
          placeholder={'{"id": "{{input.id}}"}'}
        />
        <p className="form-hint">Expressions are rendered before JSON parsing. Strings containing expression results may need quotes.</p>
      </div>
    </>
  );
}

function NotionFields({
  data,
  onChange,
  fieldId,
  fieldErrors,
}: {
  data: NotionConnectorData;
  onChange: (patch: Record<string, unknown>) => void;
  fieldId: (name: string) => string;
  fieldErrors: Record<string, string>;
}) {
  const operation = data.notionOperation || "search";
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor={fieldId("notion-operation")}>Operation</Label>
        <Select
          value={operation}
          onValueChange={(value) => onChange({ notionOperation: value as NotionOperation })}
        >
          <SelectTrigger id={fieldId("notion-operation")} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="search">Search workspace</SelectItem>
            <SelectItem value="read_page">Read page metadata</SelectItem>
            <SelectItem value="read_block">Read block and children</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {operation === "search" && (
        <>
          <div className="space-y-2">
            <Label htmlFor={fieldId("notion-query")}>Search query</Label>
            <ExpressionTextarea
              id={fieldId("notion-query")}
              rows={3}
              value={data.notionQuery || ""}
              onChange={(event) => onChange({ notionQuery: event.target.value })}
              placeholder="{{last_output}}"
            />
            <p className="form-hint">Searches pages and databases shared with this integration.</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor={fieldId("notion-page-size")}>Maximum results</Label>
            <Select
              value={String(data.notionPageSize ?? 25)}
              onValueChange={(value) => onChange({ notionPageSize: Number(value) })}
            >
              <SelectTrigger id={fieldId("notion-page-size")} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[10, 25, 50, 100].map((size) => (
                  <SelectItem key={size} value={String(size)}>{size}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </>
      )}
      {operation === "read_page" && (
        <div className="space-y-2">
          <Label htmlFor={fieldId("notion-page-id")} required>Page UUID</Label>
          <Input
            id={fieldId("notion-page-id")}
            value={data.notionPageId || ""}
            onChange={(event) => onChange({ notionPageId: event.target.value })}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            className={cn("font-mono text-xs", fieldErrors.notionPageId && "border-destructive")}
          />
          <FieldError message={fieldErrors.notionPageId} />
          <p className="form-hint">Returns page metadata. Use Read block and children for page content.</p>
        </div>
      )}
      {operation === "read_block" && (
        <div className="space-y-2">
          <Label htmlFor={fieldId("notion-block-id")} required>Block UUID</Label>
          <Input
            id={fieldId("notion-block-id")}
            value={data.notionBlockId || ""}
            onChange={(event) => onChange({ notionBlockId: event.target.value })}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            className={cn("font-mono text-xs", fieldErrors.notionBlockId && "border-destructive")}
          />
          <FieldError message={fieldErrors.notionBlockId} />
          <p className="form-hint">Returns the block and its first 100 children.</p>
        </div>
      )}
    </>
  );
}

/** Options for the existing credential select when a GraphQL/Notion node is selected. */
export function connectorCredentials(credentials: ConnectorCredential[]): ConnectorCredential[] {
  return credentials.filter(isOAuthCredential);
}
