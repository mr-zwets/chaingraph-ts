import {
  Client,
  CombinedError,
  cacheExchange,
  fetchExchange,
  subscriptionExchange,
  type AnyVariables,
  type DocumentInput,
  type OperationContext,
  type OperationResult,
  type OperationResultSource,
  type VariablesInput
} from '@urql/core';
import { retryExchange, type RetryExchangeOptions } from '@urql/exchange-retry';
import {
  createClient as createWSClient,
  type Client as WSClient,
  type ClientOptions
} from 'graphql-ws';
import {
  getLatestBlock,
  getRawTransaction,
  getUtxosForAddress,
  getUtxosForLockingBytecode,
  getUtxosForTokenCategory,
  sendRawTransaction,
  type UtxoQueryOptions
} from './chaingraphHelpers.js';
import { introspectCapabilities, type ChaingraphCapabilities } from './capabilities.js';
import {
  ChaingraphNodeResolutionError,
  ChaingraphQueryError,
  ChaingraphSubscriptionError
} from './errors.js';
import { queryChaingraphNodes } from './queries.js';
import { documentName, runDedupedQuery, runQuery, type RunQueryOptions } from './runQuery.js';

// Urql has no timeout of its own, so one is applied by wrapping fetch.
function timeoutFetch(timeoutMs?: number) {
  if (timeoutMs === undefined) return undefined;
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return fetch(input, { ...init, signal });
  };
}

// Older WebSocket implementations reject http(s):// URLs, so normalize to ws(s):// by default.
function toWebSocketUrl(url: string) {
  return url.replace(/^http(s?):\/\//i, (_, s: string) => (s ? 'wss://' : 'ws://'));
}

export type ChaingraphNetwork = 'mainnet' | 'chipnet' | 'testnet' | 'regtest';

export interface ChaingraphNode {
  name: string;
  /** Used by send_transaction to pick which node broadcasts. */
  internalId?: number;
}

export interface ChaingraphClientOptions {
  /** Picks the indexed node by name, on instances that index more than one network. */
  network?: ChaingraphNetwork;
  /** Exact node name, for instances whose names do not contain the network. */
  nodeName?: string;
  /** Filter out replaced and orphaned transactions. Defaults to true. */
  filterReplaced?: boolean;
  /** Extra request headers, for instances behind authentication. Queries only: subscriptions
   *  authenticate through `wsOptions.connectionParams`. */
  headers?: Record<string, string>;
  /** Aborts a request after this many milliseconds. Unset means no timeout. */
  timeoutMs?: number;
  /** Retry options, or false to send every operation once. Defaults to two attempts. */
  retry?: Partial<RetryExchangeOptions> | false;
  /** Passed to the graphql-ws client used for subscriptions. */
  wsOptions?: Partial<ClientOptions>;
  /** Override schema capability detection (skips introspection when all flags are specified). */
  capabilities?: Partial<ChaingraphCapabilities>;
}

// Only network errors are retried; a GraphQL error is deterministic and retrying it just waits.
// Mutations are never retried: send_transaction is not idempotent from the caller's side, and a
// broadcast that reached the node before the response timed out would fail on the second try
// with an already-known error, reported to the caller as a failure for a transaction that went
// out. maxNumberAttempts counts attempts, not retries: 2 means one retry.
const defaultRetryOptions: Partial<RetryExchangeOptions> = {
  initialDelayMs: 1000,
  maxDelayMs: 10000,
  maxNumberAttempts: 2,
  retryIf: (error, operation) => operation.kind !== 'mutation' && Boolean(error?.networkError)
};

export class ChaingraphClient {
  client: Client;
  options: ChaingraphClientOptions;

  private wsClient: WSClient;
  private resolvedNode?: Promise<ChaingraphNode | undefined>;
  private detectedCapabilities?: Promise<ChaingraphCapabilities>;
  private readonly downgradedCapabilities = new Set<keyof ChaingraphCapabilities>();
  private readonly inFlightQueries = new Map<string, Promise<unknown>>();

  constructor(
    chaingraphUrl: string,
    options: ChaingraphClientOptions = {}
  ) {
    this.options = options;
    const wsClient = createWSClient({ url: toWebSocketUrl(chaingraphUrl), ...options.wsOptions });
    this.wsClient = wsClient;

    const exchanges = [cacheExchange];
    if (options.retry !== false) {
      const retryOptions = options.retry ?? {};
      const userRetryIf = retryOptions.retryIf ?? defaultRetryOptions.retryIf!;
      // Order matters: retryExchange has to come before fetchExchange.
      // Mutations are never retried even when the caller supplies a custom retryIf.
      exchanges.push(retryExchange({
        ...defaultRetryOptions,
        ...retryOptions,
        retryIf: (error, operation) => operation.kind !== 'mutation' && userRetryIf(error, operation)
      }));
    }
    exchanges.push(fetchExchange);
    exchanges.push(subscriptionExchange({
      forwardSubscription(request) {
        const input = { ...request, query: request.query || '' };
        return {
          subscribe(sink) {
            const unsubscribe = wsClient.subscribe(input, sink);
            return { unsubscribe };
          },
        };
      },
    }));

    // create Urql client with subscriptionExchange
    this.client = new Client({
      url: chaingraphUrl,
      exchanges,
      fetchOptions: { headers: options.headers },
      fetch: timeoutFetch(options.timeoutMs),
      // disable urql cache
      requestPolicy: "network-only",
      // Force POST for all operations, as Hasura uses POST endpoints
      preferGetMethod: false
    });
  }

  /** Closes the websocket, so a script that subscribed can exit. */
  async close() {
    await this.wsClient.dispose();
  }

  // Expose the query method as a class method
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<Data = any, Variables extends AnyVariables = AnyVariables>(
    query: DocumentInput<Data, Variables>,
    variables: Variables,
    context?: Partial<OperationContext>
  ): OperationResultSource<OperationResult<Data, Variables>> {
    return this.client.query(query, variables, context);
  }

  /**
   * Executes a GraphQL query and returns its `data`, throwing `ChaingraphQueryError` on
   * transport or GraphQL errors. Concurrent identical calls share one in-flight HTTP request
   * unless `{ fresh: true }` or a per-call `context` is passed.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runQuery<Data = any, Variables extends AnyVariables = AnyVariables>(
    query: DocumentInput<Data, Variables>,
    variables: VariablesInput<Variables>,
    options?: RunQueryOptions
  ): Promise<Data> {
    return runDedupedQuery(this.inFlightQueries, this.client, query, variables, options);
  }

  // Expose the subscribe method as a class method
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  subscribe<Data = any, Variables extends AnyVariables = AnyVariables>(
    query: DocumentInput<Data, Variables>,
    variables: Variables,
    context?: Partial<OperationContext>
  ): OperationResultSource<OperationResult<Data, Variables>> {
    return this.client.subscription(query, variables, context);
  }

  // Wonka is stream based rather than promise based, so an error thrown by the callback would
  // otherwise surface as an unhandled rejection. Note that results are not queued behind the
  // callback: a slow async callback can still be running when the next result arrives.
  subscribeWithCallback<Data, Variables extends AnyVariables>(
    query: DocumentInput<Data, Variables>,
    variables: Variables,
    callback: (data: Data) => void | Promise<void>,
    onError?: (error: unknown) => void
    // annotated because the inferred wonka Subscription type is not portable
  ): { unsubscribe: () => void } {
    const name = documentName(query);
    return this.client.subscription(query, variables).subscribe(async result => {
      try {
        if (result.error) throw new ChaingraphSubscriptionError(name, result.error);
        if (!result.data) {
          throw new ChaingraphSubscriptionError(name, new Error('no data returned'));
        }
        await callback(result.data);
      } catch (error) {
        if (onError) {
          onError(error);
          return;
        }
        console.error(error);
      }
    });
  }

  /**
   * The node queries are scoped to, looked up once and then cached.
   *
   * Returns undefined when the instance does not expose its nodes, so callers can fall back to
   * unfiltered queries. Throws when the instance indexes several networks and none was picked.
   */
  async resolveNode(options?: { fallbackToNodeName?: boolean }) {
    const pending = (this.resolvedNode ??= this.lookUpNode());
    try {
      return await pending;
    } catch (error) {
      if (error instanceof ChaingraphNodeResolutionError) throw error;
      // The lookup failed rather than answering, so it is not cached: a temporary outage should
      // not leave this client unfiltered for the rest of its life. Guard against clearing a newer
      // in-flight lookup started after another concurrent caller already cleared this failure.
      if (this.resolvedNode === pending) this.resolvedNode = undefined;
      // A configured node name cannot mix chains, so it stands in for read lookups. Callers that
      // require internalId (broadcasting) opt out so the underlying query error is preserved.
      const { nodeName } = this.options;
      if (nodeName && options?.fallbackToNodeName !== false) return { name: nodeName };
      throw error;
    }
  }

  private async lookUpNode() {
    const { network, nodeName } = this.options;

    const nodes = (await runQuery(this.client, queryChaingraphNodes, {})).node;
    const names = nodes.map(node => node.name);
    const toNode = (name: string): ChaingraphNode => ({
      name,
      internalId: nodes.find(node => node.name === name)?.internal_id
    });

    if (nodeName) {
      if (!names.includes(nodeName)) {
        throw new ChaingraphNodeResolutionError(
          `Chaingraph instance has no node named '${nodeName}', it indexes: ${names.join(', ')}`,
          names
        );
      }
      return toNode(nodeName);
    }

    if (network) {
      const matches = names.filter(name => name.includes(network));
      if (matches.length === 1) return toNode(matches[0]);
      if (matches.length === 0) {
        throw new ChaingraphNodeResolutionError(
          `Chaingraph instance indexes no '${network}' node, it indexes: ${names.join(', ')}`,
          names
        );
      }
      throw new ChaingraphNodeResolutionError(
        `Several nodes match network '${network}' (${matches.join(', ')}), pass 'nodeName' instead`,
        names
      );
    }

    if (names.length === 1) return toNode(names[0]);
    if (names.length === 0) return undefined;
    throw new ChaingraphNodeResolutionError(
      `Chaingraph instance indexes several networks (${names.join(', ')}), ` +
      `pass 'network' or 'nodeName' to the ChaingraphClient so results are not mixed`,
      names
    );
  }

  /**
   * Detects optional schema fast paths (`unspent_output`, `node_block.block_height`) via a single
   * cached GraphQL introspection query. Flags set in `options.capabilities` skip introspection for
   * those flags unless later downgraded by a backend missing-field error; if both flags are known
   * upfront, no introspection query is sent.
   *
   * On a transient transport error, warns once and clears the cache so the next call retries. On a
   * deterministic GraphQL error (such as introspection disabled), warns once and caches `false`.
   */
  async getCapabilities(): Promise<ChaingraphCapabilities> {
    const overrides = this.options.capabilities;
    const resolveFlag = (flag: keyof ChaingraphCapabilities, fallback?: boolean) => {
      if (this.downgradedCapabilities.has(flag)) return false;
      return overrides?.[flag] ?? fallback;
    };

    const staticUnspent = resolveFlag('unspentOutput');
    const staticNodeBlock = resolveFlag('nodeBlockHeight');
    if (staticUnspent !== undefined && staticNodeBlock !== undefined) {
      return { unspentOutput: staticUnspent, nodeBlockHeight: staticNodeBlock };
    }

    if (!this.detectedCapabilities) {
      const pending = introspectCapabilities(this.client).catch((error: unknown) => {
        const isDeterministicGraphqlError =
          error instanceof ChaingraphQueryError &&
          error.cause instanceof CombinedError &&
          error.cause.graphQLErrors.length > 0 &&
          !error.cause.networkError;
        // Transient network errors clear the cache so a later call retries; deterministic GraphQL
        // errors (e.g. introspection disabled) stay cached as false to avoid hammering every call.
        if (!isDeterministicGraphqlError && this.detectedCapabilities === pending) {
          this.detectedCapabilities = undefined;
        }
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(
          `chaingraph-ts: capability introspection failed (${reason}); falling back to stock queries`
        );
        return { unspentOutput: false, nodeBlockHeight: false };
      });
      this.detectedCapabilities = pending;
    }

    const detected = await this.detectedCapabilities;
    return {
      unspentOutput: resolveFlag('unspentOutput', detected.unspentOutput) ?? false,
      nodeBlockHeight: resolveFlag('nodeBlockHeight', detected.nodeBlockHeight) ?? false
    };
  }

  private downgradeCapability(flag: keyof ChaingraphCapabilities) {
    this.downgradedCapabilities.add(flag);
  }

  async sendRawTransaction(rawTransactionHex: string){
    return await sendRawTransaction.call(this, rawTransactionHex)
  }

  /** Returns undefined when the instance has never seen the transaction. */
  async getRawTransaction(txid: string) {
    return await getRawTransaction.call(this, txid);
  }

  async getLatestBlock() {
    return await getLatestBlock.call(this, flag => this.downgradeCapability(flag));
  }

  async getBlockHeight() {
    const block = await this.getLatestBlock();
    return block?.height;
  }

  async getUtxosForAddress(address: string, options?: UtxoQueryOptions){
    return await getUtxosForAddress.call(this, address, options)
  }

  async getUtxosForLockingBytecode(lockingBytecode: string, options?: UtxoQueryOptions){
    return await getUtxosForLockingBytecode.call(this, lockingBytecode, options)
  }

  async getUtxosForTokenCategory(tokenCategory: string, options?: UtxoQueryOptions){
    return await getUtxosForTokenCategory.call(
      this,
      tokenCategory,
      options,
      flag => this.downgradeCapability(flag)
    )
  }
}
