import {
  stringifyDocument,
  type AnyVariables,
  type Client,
  type DocumentInput,
  type OperationContext,
  type TypedDocumentNode,
  type VariablesInput
} from '@urql/core';
import type { DocumentNode } from 'graphql';
import { ChaingraphQueryError } from './errors.js';

export interface RunQueryOptions {
  /** Bypass in-flight request deduplication and issue a fresh HTTP request. */
  fresh?: boolean;
  /** Optional urql operation context (also bypasses deduplication to avoid sharing per-call context). */
  context?: Partial<OperationContext>;
}

// Queries may be passed as a string, which carries no operation name.
export function documentName(document: string | DocumentNode) {
  if (typeof document === 'string') return 'anonymous';
  return operationName(document);
}

export function operationName(document: DocumentNode) {
  for (const definition of document.definitions) {
    if (definition.kind === 'OperationDefinition' && definition.name) return definition.name.value;
  }
  return 'anonymous';
}

function canonicalize(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'bigint') return { __bigint: value.toString() };
  if (value === null || typeof value !== 'object') return value;

  if (seen.has(value)) throw new TypeError('circular variable reference');
  seen.add(value);
  try {
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return canonicalize((value as { toJSON: () => unknown }).toJSON(), seen);
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return { __bytes: Array.from(bytes) };
    }
    if (Array.isArray(value)) return value.map(item => canonicalize(item, seen));

    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

export function queryDedupKey(
  document: DocumentInput<unknown, AnyVariables>,
  variables: unknown
): string | undefined {
  try {
    const source = stringifyDocument(document);
    return `${source}\0${JSON.stringify(canonicalize(variables, new WeakSet()))}`;
  } catch {
    return undefined;
  }
}

// Urql reports failures on the result instead of rejecting, so reading only 'data' turns a
// network error into an empty response. These wrappers throw instead.
export async function runQuery<Data, Variables extends AnyVariables>(
  client: Client,
  document: DocumentInput<Data, Variables>,
  variables: VariablesInput<Variables>,
  context?: Partial<OperationContext>
) {
  const result = await client.query(document, variables, context).toPromise();
  if (result.error) throw new ChaingraphQueryError(documentName(document), result.error);
  if (!result.data) {
    throw new ChaingraphQueryError(documentName(document), new Error('no data returned'));
  }
  return result.data;
}

/**
 * Runs a GraphQL query with in-flight deduplication: concurrent identical calls share one HTTP
 * request, and the entry is removed as soon as it settles (never caching results or errors).
 */
export async function runDedupedQuery<Data, Variables extends AnyVariables>(
  inFlight: Map<string, Promise<unknown>>,
  client: Client,
  document: DocumentInput<Data, Variables>,
  variables: VariablesInput<Variables>,
  options?: RunQueryOptions
): Promise<Data> {
  if (options?.fresh || options?.context !== undefined) {
    return runQuery(client, document, variables, options?.context);
  }
  const key = queryDedupKey(document, variables);
  if (key === undefined) {
    return runQuery(client, document, variables);
  }
  const existing = inFlight.get(key);
  if (existing) return existing as Promise<Data>;

  const pending = runQuery(client, document, variables).finally(() => {
    if (inFlight.get(key) === pending) inFlight.delete(key);
  });
  inFlight.set(key, pending);
  return pending;
}

export async function runMutation<Data, Variables extends AnyVariables>(
  client: Client,
  document: TypedDocumentNode<Data, Variables>,
  variables: VariablesInput<Variables>
) {
  const result = await client.mutation(document, variables).toPromise();
  if (result.error) throw new ChaingraphQueryError(operationName(document), result.error);
  if (!result.data) {
    throw new ChaingraphQueryError(operationName(document), new Error('no data returned'));
  }
  return result.data;
}
