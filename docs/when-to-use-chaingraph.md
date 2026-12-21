# When to use Chaingraph (vs. Fulcrum, Blockbook, and BCHD)

Chaingraph is the most expressive way to query Bitcoin Cash, and also the most expensive one to
depend on: it runs a full Postgres + Hasura stack that is heavy to self-host, and there is no
public instance with an uptime SLA. Knowing where Chaingraph earns its place — and where Fulcrum,
Blockbook, or BCHD is the better tool — keeps your infrastructure lean and reliable.

## Comparing BCH chain backends

| Backend | How it indexes | Best fit | Operational profile | Where it hits a wall |
|---|---|---|---|---|
| **Fulcrum (Electrum)** | By scripthash (address): UTXOs, per-address tx history, raw txs | Wallets, user & contract live state, tx broadcast, O(1) push (`scripthash` / `headers` subscribe) | Cheap to host; many reliable public servers | No token-category index, no `spent_by`, no server-side history filtering, no authchains |
| **Blockbook** | By address, xpub, and tx (RocksDB) | HD wallet xpub scanning, lightweight block explorers, address balances & history | Much lighter to self-host than Postgres + Hasura | Address/xpub-centric; no arbitrary graph joins, `spent_by` traversal, authchains, or commitment/shape filtering |
| **BCHD** | Full node + gRPC (optional address/tx index, Neutrino filters) | SPV/Neutrino wallets, direct full-node gRPC streaming, raw block/mempool feeds | Full-node footprint without a relational DB layer | Not a GraphQL/SQL query engine; no ad-hoc token-wide, commitment, or `spent_by` queries |
| **Chaingraph** | Full relational transaction graph in Postgres (GraphQL) | Token-wide holder/NFT lookups, authchains/BCMR, `spent_by` traversal, protocol-wide analytics | Heavy RAM/disk/ops footprint; no public SLA | Overkill for address-only wallet reads, single-contract UTXOs, or plain broadcasting |

## Where Chaingraph is genuinely needed

### 1. Token-indexed reverse lookups (hard wall on address indexers)

If you need every UTXO or holder of a CashTokens category, the current owner of a specific NFT, or
every minting baton for a category, an address-keyed indexer cannot answer unless you already know
every holder's address.

Notice the sharp boundary between **scattered user holders** and a **known contract address**:

- **Scattered across user addresses** (e.g. all holders of a fungible token, or who currently owns
  NFT X): requires Chaingraph — even for current unspent state.
- **Anchored at a known contract address** (e.g. all active vaults or receipts held inside one
  covenant P2SH32 address): Fulcrum answers this trivially with a single `listunspent` call.

### 2. Authchain and BCMR metadata resolution

Following an authchain from genesis through arbitrary spends to its current authhead is a recursive
transaction-graph query that Chaingraph exposes directly (`authchains { authhead { hash } }`).

### 3. Protocol-wide history and filtered graph queries

Questions like "every liquidation in block range `[A, B)`", "all transactions spending a specific
covenant shape", or "all outputs with NFT commitment prefix `P`" require server-side filtering over
inputs, outputs, `spent_by`, token metadata, and block heights.

With Fulcrum, history only arrives per address (`get_history`) with no filtering:

- **Walkable small history (judgment call):** Reconstructing one user's handful of positions by
  walking a linear UTXO thread backward works on Fulcrum (~3 round-trips per step: `get_history` →
  `transaction.get` → resolve outpoint). Chaingraph is faster and cleaner, but Fulcrum can do it.
- **Protocol-wide or hot-contract history (practical wall):** Scanning every transaction across a
  high-traffic contract address and filtering client-side does not scale. This needs Chaingraph.

### 4. Cross-address / token-wide live watches (with caveats)

For live notifications on a **known address, contract, or block tip**, Fulcrum's
`blockchain.scripthash.subscribe` and `blockchain.headers.subscribe` are strictly better: they are
O(1) push notifications with zero database polling load.

Chaingraph subscriptions only earn their keep when you must watch a **cross-address or token-wide
`where` clause** — and even then, remember Hasura live queries poll SQL every ~1s and collapse
intermediate changes (see [querying-chaingraph.md](./querying-chaingraph.md#subscriptions-re-run-their-query)).
Lightweight HTTP polling is often safer for public web apps.

## Where you should pick another backend

- **User-centric wallets:** Balances, UTXOs, token holdings, and transaction history anchored on
  the user's own addresses belong on **Fulcrum** (or **Blockbook** if you want server-side xpub
  derivation scanning, or **BCHD** for Neutrino SPV).
- **Live state at known contract addresses:** One Fulcrum `listunspent` call beats a Chaingraph
  dependency.
- **Broadcasting transactions:** Most production apps broadcast through Fulcrum or a full node
  rather than Chaingraph's `send_transaction` mutation.

## The hybrid pattern (graceful degradation)

Many BCH dApps have two halves:

- **User-facing core** (balances, active positions, building and broadcasting transactions, live
  address/tip updates) → run on **Fulcrum**. It is fast, redundant, and works without hosting an
  indexer.
- **Rich context & protocol analytics** (lifetime position history, all-holders lists, global
  stats, authchains) → layer **Chaingraph** on top.

Designing along that seam means a user-facing dApp stays functional (current-state-only) even if
your Chaingraph instance goes down, while a protocol dashboard or token explorer honestly commits
to self-hosting Chaingraph.

> Note: Fulcrum has explored adding optional token and `spent_by` indexes. If those ship widely,
> reverse token lookups and forward UTXO walks will become practical on Fulcrum too, narrowing
> Chaingraph's exclusive territory even further to complex relational analytics and authchains.
