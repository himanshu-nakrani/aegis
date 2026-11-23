/** Connector node fields consumed by first-class GraphQL and Notion integrations. */
export type ConnectorIntegrationType = "graphql" | "notion";
export type NotionOperation = "search" | "read_page" | "read_block";

export interface GraphQLConnectorData {
  integrationType: "graphql";
  /** GraphQL and Notion intentionally share the reusable OAuth bearer credential. */
  credentialId?: string;
  credentialName?: string;
  graphqlUrl?: string;
  graphqlQuery?: string;
  graphqlVariables?: string;
}

export interface NotionConnectorData {
  integrationType: "notion";
  credentialId?: string;
  credentialName?: string;
  notionOperation?: NotionOperation;
  notionQuery?: string;
  notionPageId?: string;
  notionBlockId?: string;
  notionPageSize?: number;
}

export const GRAPHQL_DEFAULTS: GraphQLConnectorData = {
  integrationType: "graphql",
  graphqlUrl: "https://api.example.com/graphql",
  graphqlQuery: "query {\n  viewer {\n    id\n  }\n}",
  graphqlVariables: "{}",
};

export const NOTION_DEFAULTS: NotionConnectorData = {
  integrationType: "notion",
  notionOperation: "search",
  notionQuery: "{{last_output}}",
  notionPageSize: 25,
};

/** A credential accepted by connector selectors, independent of canvas node types. */
export type ConnectorCredential = { id: string; name: string; type: string };
export function isOAuthCredential(credential: ConnectorCredential): boolean {
  return credential.type === "oauth";
}
