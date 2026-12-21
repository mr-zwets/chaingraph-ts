import { gql, type Client, type TypedDocumentNode } from '@urql/core';
import { runQuery } from './runQuery.js';

export interface ChaingraphCapabilities {
  /** Instance exposes `unspent_output(node_name)` for indexed per-node token UTXO lookups. */
  unspentOutput: boolean;
  /** Instance exposes `node_block.block_height` for fast per-node tip lookups on multi-network instances. */
  nodeBlockHeight: boolean;
}

export const UNSPENT_OUTPUT_FIELD = 'unspent_output';
export const NODE_BLOCK_HEIGHT_FIELD = 'block_height';

interface CapabilitiesIntrospectionResult {
  queryRoot: { fields: { name: string }[] | null } | null;
  nodeBlock: { fields: { name: string }[] | null } | null;
}

export const queryChaingraphCapabilities = gql(`query ChaingraphCapabilities {
  queryRoot: __type(name: "query_root") {
    fields {
      name
    }
  }
  nodeBlock: __type(name: "node_block") {
    fields {
      name
    }
  }
}`) as TypedDocumentNode<CapabilitiesIntrospectionResult, Record<string, never>>;

export async function introspectCapabilities(client: Client): Promise<ChaingraphCapabilities> {
  const data = await runQuery(client, queryChaingraphCapabilities, {});
  const queryRootFields = data.queryRoot?.fields ?? [];
  const nodeBlockFields = data.nodeBlock?.fields ?? [];
  return {
    unspentOutput: queryRootFields.some(field => field.name === UNSPENT_OUTPUT_FIELD),
    nodeBlockHeight: nodeBlockFields.some(field => field.name === NODE_BLOCK_HEIGHT_FIELD)
  };
}

/** Matches Hasura / GraphQL validation errors when a backend behind the endpoint lacks a fork field. */
export function isMissingFieldError(error: unknown, fieldName: string) {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes(fieldName) &&
    /not found|no such|unexpected|cannot query field|not defined/i.test(error.message)
  );
}
