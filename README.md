# Chaingraph-ts

Chaingraph-ts is a TypeScript library that simplifies using [Chaingraph](https://chaingraph.cash/) by providing type-safe GraphQL queries, production-safe defaults, and helper functions.

> **Do you need Chaingraph?** Reach for Chaingraph when you need **token-wide holder/NFT lookups, authchain/BCMR resolution, `spent_by` graph traversal, or protocol-wide history**. If you only need a user's UTXOs, balances, contract `listunspent`, or tx broadcasting, start with **Fulcrum (Electrum)**, **Blockbook**, or **BCHD** instead — see [When to use Chaingraph](./docs/when-to-use-chaingraph.md).

## Features

- **Type-Safe GraphQL (`graphql` via `gql.tada`):** Write custom Chaingraph queries with full schema autocomplete and inferred result/variable types — no manual schema generation or Urql setup required.
- **Correct by Default:** Single-node scoping (so multi-network instances never silently mix chains), `\x` `bytea` helpers (`hexToBytea` / `byteaToHex`), `paginate()` with Hasura row-cap guards, request timeouts (`timeoutMs`), and network retries that never retry mutations.
- **Convenience Helpers:** `getUtxosForAddress` and `getUtxosForLockingBytecode` (P2SH32-safe via `search_output`, double-spend filtered, keyset-paged), `getRawTransaction`, `sendRawTransaction`, and `getBlockHeight` for when you already have a Chaingraph client.

## Documentation

- [When to use Chaingraph](./docs/when-to-use-chaingraph.md): choosing between Chaingraph, Fulcrum (Electrum), Blockbook, and BCHD.
- [Querying Chaingraph](./docs/querying-chaingraph.md): the `bytea` hex convention, scoping queries to a node, double spends, `search_output`, block ordering, pagination, and subscription limitations.
- [Migrating to v0.3.0](./docs/migration-v0.3.0.md): breaking changes introduced in `v0.3.0`.

## Install

```bash
pnpm add chaingraph-ts
```

## Example: Typed GraphQL Query (AuthHead Resolution)

Chaingraph shines at graph queries that address-indexed servers cannot answer — such as resolving a token's current AuthHead transaction along its authchain:

```ts
import { ChaingraphClient, graphql, hexToBytea, byteaToHex } from "chaingraph-ts";

const chaingraphUrl = "https://gql.chaingraph.pat.mn/v1/graphql";
const chaingraphClient = new ChaingraphClient(chaingraphUrl);

const queryReqAuthHead = graphql(`query authHeadTransactionId(
  $tokenId: bytea!
){
  transaction(
    where: {
      hash: { _eq: $tokenId }
    }
  ) {
    authchains {
      authhead {
        hash
      }
    }
  }
}`);

// hexToBytea adds the '\x' prefix Postgres bytea variables expect
const tokenId = "8473d94f604de351cdee3030f6c354d36b257861ad8e95bbc0a06fbab2a2f9cf";
const result = await chaingraphClient.query(queryReqAuthHead, {
  tokenId: hexToBytea(tokenId),
});

// urql reports failures on .error rather than rejecting
if (result.error) {
  throw result.error;
}
const authHeadTxId = result.data?.transaction?.[0]?.authchains?.[0]?.authhead?.hash;
if (!authHeadTxId) {
  throw new Error("No authhead found for this token");
}

// results carry the '\x' prefix; byteaToHex strips it again
console.log("Auth Head Transaction Hash:", byteaToHex(authHeadTxId));
```

## Client Options

```ts
const chaingraphClient = new ChaingraphClient(chaingraphUrl, {
  network: "mainnet",        // required on instances indexing several networks
  nodeName: "graph-mainnet", // alternative to network, when names do not contain it
  filterReplaced: true,      // exclude replaced and orphaned transactions (default)
  headers: { authorization: "..." },
  timeoutMs: 20_000,         // urql has no timeout of its own
  retry: false,              // network errors get one retry by default (mutations never do)
});
```

Instances that index several networks throw `ChaingraphNodeResolutionError` until `network` or `nodeName` picks one, so results are never a silent mix of chains.

`headers` applies to queries and mutations only. Subscriptions go over WebSocket and authenticate through `wsOptions: { connectionParams: { ... } }`.

## Convenience Helpers

If you already depend on Chaingraph, built-in helpers handle node scoping, `\x` hex conversion, double-spend filtering, P2SH32 `search_output` prefixing, and keyset pagination:

```ts
import { ChaingraphClient } from "chaingraph-ts";

const chaingraphClient = new ChaingraphClient("https://gql.chaingraph.pat.mn/v1/graphql");

const height = await chaingraphClient.getBlockHeight();
const rawTx = await chaingraphClient.getRawTransaction(
  "4db095f34d632a4daf942142c291f1f2abb5ba2e1ccac919d85bdc2f671fb251"
);
const utxos = await chaingraphClient.getUtxosForAddress("bitcoincash:...");
```

*(For apps that only need these lookups, an Electrum/Fulcrum server is usually faster and cheaper than running Chaingraph.)*

## Subscriptions

> For known addresses, contracts, or plain block tips, Fulcrum's `scripthash.subscribe` / `headers.subscribe` is lighter. Use Chaingraph subscriptions when you need a cross-address or token-wide `where` filter (and keep the subscribed query small).

```ts
import { ChaingraphClient, graphql } from "chaingraph-ts";

const chaingraphClient = new ChaingraphClient("https://gql.chaingraph.pat.mn/v1/graphql");

const newBlockSubscription = graphql(`subscription MonitorNewBlocks {
  block(order_by: { height: desc }, limit: 1) {
    height
    timestamp
  }
}`);

let blockHeight = 0;
const subscription = chaingraphClient.subscribeWithCallback(
  newBlockSubscription,
  {},
  async data => {
    const { height, timestamp } = data.block[0];
    if (Number(height) <= blockHeight) return;
    blockHeight = Number(height);
    console.log(`New block ${blockHeight} at ${timestamp}`);
  },
  error => console.error("New block subscription error:", error)
);

// Unsubscribe and close the websocket when done
// subscription.unsubscribe();
// await chaingraphClient.close();
```

`subscribeWithCallback` routes subscription errors and callback throws to `onError` (note that slow async callbacks are not queued behind earlier ticks). `subscribe` returns the raw urql result source if you prefer to handle the stream yourself. See [docs/querying-chaingraph.md](./docs/querying-chaingraph.md#subscriptions-re-run-their-query) for Hasura polling costs, limitations, and lighter alternatives (HTTP polling or Fulcrum push).

## Details

Chaingraph-ts is built on top of:

- [Urql](https://commerce.nearform.com/open-source/urql/docs/): A lightweight GraphQL client for handling queries and subscriptions.
- [gql.tada](https://gql-tada.0no.co/): End-to-end TypeScript inference directly from Chaingraph's GraphQL schema.

There is a straight path to moving to `Urql` + `gql.tada` directly if you ever want custom schema extensions or exchanges. To explore Chaingraph's schema interactively, visit [try.chaingraph.cash](https://try.chaingraph.cash/).

## Build & Test

```bash
pnpm run build             # compile TypeScript and copy schema types
pnpm run test:unit         # offline unit tests
pnpm run test:integration  # live Chaingraph instance tests
pnpm run check             # typecheck and lint
```
