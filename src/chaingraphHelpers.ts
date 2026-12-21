import type { ChaingraphClient } from "./ChaingraphClient.js";
import { binToHex, cashAddressToLockingBytecode } from "@bitauth/libauth";
import { byteaToHex, hexesToTextArray, hexToBytea, lockingBytecodePrefix } from "./bytea.js";
import {
  isMissingFieldError,
  NODE_BLOCK_HEIGHT_FIELD,
  UNSPENT_OUTPUT_FIELD,
  type ChaingraphCapabilities
} from "./capabilities.js";
import {
  mutationSendRawTransaction,
  queryLatestBlock,
  queryLatestBlockForNode,
  queryLatestBlockForNodeFast,
  queryRawTransaction,
  queryTokenUtxosFilteredByNode,
  queryTokenUtxosFromUnspentOutput,
  queryTokenUtxosUnfiltered,
  queryUtxosFilteredByNode,
  queryUtxosUnfiltered
} from "./queries.js";
import { paginateKeyset } from "./paginate.js";
import { runMutation, runQuery } from "./runQuery.js";

export interface UtxoQueryOptions {
  /** Overrides the client's filterReplaced setting for this call. */
  filterReplaced?: boolean;
}

export interface ChaingraphUtxo {
  transaction_hash: string;
  output_index: string;
  value_satoshis: string;
  locking_bytecode: string;
  token_category: string | null;
  fungible_token_amount: string | null;
  nonfungible_token_commitment: string | null;
  nonfungible_token_capability: 'none' | 'mutable' | 'minting' | null;
}

export interface ChaingraphBlock {
  hash: string;
  height: number;
  timestamp: number;
}

function byteaToHexOrNull(value: string | null | undefined) {
  if (value === null || value === undefined) return null;
  return byteaToHex(value);
}

function normalizeUtxo(output: ChaingraphUtxo): ChaingraphUtxo {
  return {
    ...output,
    transaction_hash: byteaToHex(output.transaction_hash),
    locking_bytecode: byteaToHex(output.locking_bytecode),
    token_category: byteaToHexOrNull(output.token_category),
    nonfungible_token_commitment: byteaToHexOrNull(output.nonfungible_token_commitment)
  };
}

// Resolves the node to filter by, or undefined when filtering is off or unavailable.
async function nodeToFilterBy(
  client: ChaingraphClient,
  options?: UtxoQueryOptions
) {
  const filterReplaced = options?.filterReplaced ?? client.options.filterReplaced ?? true;
  if (!filterReplaced) return undefined;

  // Only an instance that indexes no nodes at all resolves to undefined; a lookup that failed
  // throws instead of quietly dropping the filter.
  const node = await client.resolveNode();
  if (!node) {
    console.warn(
      'chaingraph-ts: instance indexes no nodes, querying without filtering out replaced ' +
      'and orphaned transactions'
    );
  }
  return node?.name;
}

export async function getUtxosForAddress(
  this: ChaingraphClient,
  address: string,
  options?: UtxoQueryOptions
) {
  const resultDecodeCashAddress = cashAddressToLockingBytecode(address)
  if(typeof resultDecodeCashAddress === 'string'){
    throw new Error(resultDecodeCashAddress)
  }

  return await getUtxosForLockingBytecode.call(
    this, binToHex(resultDecodeCashAddress.bytecode), options
  )
}

export async function getUtxosForLockingBytecode(
  this: ChaingraphClient,
  addressLockingBytecode: string,
  options?: UtxoQueryOptions
) {
  const lockingBytecodeHexes = hexesToTextArray([lockingBytecodePrefix(addressLockingBytecode)])
  const lockingBytecode = hexToBytea(addressLockingBytecode)
  const node = await nodeToFilterBy(this, options)

  const fetchPage = async (
    limit: number,
    cursor: { transactionHash: string; outputIndex: string }
  ) => {
    const cursorVars = {
      afterTransactionHash: cursor.transactionHash,
      afterOutputIndex: cursor.outputIndex
    }
    if (node) {
      const variables = { lockingBytecodeHexes, lockingBytecode, node, limit, ...cursorVars }
      return (await runQuery(this.client, queryUtxosFilteredByNode, variables)).search_output
    }
    const variables = { lockingBytecodeHexes, lockingBytecode, limit, ...cursorVars }
    return (await runQuery(this.client, queryUtxosUnfiltered, variables)).search_output
  }
  const outputs: ChaingraphUtxo[] = await paginateKeyset(
    { transactionHash: '\\x', outputIndex: '-1' },
    fetchPage,
    last => ({ transactionHash: last.transaction_hash, outputIndex: last.output_index }),
    output => `${output.transaction_hash}:${output.output_index}`
  )

  return outputs.map(normalizeUtxo)
}

export async function getUtxosForTokenCategory(
  this: ChaingraphClient,
  tokenCategoryHex: string,
  options?: UtxoQueryOptions,
  onMissingCapability?: (flag: keyof ChaingraphCapabilities) => void
) {
  const tokenCategory = hexToBytea(tokenCategoryHex)
  const node = await nodeToFilterBy(this, options)

  const pageTokenUtxos = async (useUnspentOutput: boolean) => {
    const fetchPage = async (
      limit: number,
      cursor: { transactionHash: string; outputIndex: string }
    ) => {
      const cursorVars = {
        afterTransactionHash: cursor.transactionHash,
        afterOutputIndex: cursor.outputIndex
      }
      if (node && useUnspentOutput) {
        const variables = { tokenCategory, node, limit, ...cursorVars }
        return (
          await runQuery(this.client, queryTokenUtxosFromUnspentOutput, variables)
        ).unspent_output
      }
      if (node) {
        const variables = { tokenCategory, node, limit, ...cursorVars }
        return (await runQuery(this.client, queryTokenUtxosFilteredByNode, variables)).output
      }
      const variables = { tokenCategory, limit, ...cursorVars }
      return (await runQuery(this.client, queryTokenUtxosUnfiltered, variables)).output
    }
    return paginateKeyset<ChaingraphUtxo, { transactionHash: string; outputIndex: string }>(
      { transactionHash: '\\x', outputIndex: '-1' },
      fetchPage,
      last => ({ transactionHash: last.transaction_hash, outputIndex: last.output_index }),
      output => `${output.transaction_hash}:${output.output_index}`
    )
  }

  let outputs: ChaingraphUtxo[]
  if (node) {
    const { unspentOutput } = await this.getCapabilities()
    if (unspentOutput) {
      try {
        outputs = await pageTokenUtxos(true)
      } catch (error) {
        if (!isMissingFieldError(error, UNSPENT_OUTPUT_FIELD)) throw error
        onMissingCapability?.('unspentOutput')
        outputs = await pageTokenUtxos(false)
      }
    } else {
      outputs = await pageTokenUtxos(false)
    }
  } else {
    outputs = await pageTokenUtxos(false)
  }

  return outputs.map(normalizeUtxo)
}

export async function sendRawTransaction(
  this: ChaingraphClient,
  rawTransactionHex: string
) {
  // Broadcasting needs the node's internal_id, so a failed node lookup must raise its real
  // error rather than falling back to a name-only placeholder or guessing node 1.
  const node = await this.resolveNode({ fallbackToNodeName: false })
  const returnData = await runMutation(this.client, mutationSendRawTransaction, {
    rawTransactionHex,
    // Only default to node 1 when the instance exposes no node rows at all.
    nodeInternalId: node?.internalId ?? 1
  })
  const { send_transaction } = returnData
  return {
    ...returnData,
    send_transaction: {
      ...send_transaction,
      transaction_hash: byteaToHexOrNull(send_transaction.transaction_hash)
    }
  }
}

// Returns undefined when the instance has never seen the transaction.
export async function getRawTransaction(
  this: ChaingraphClient,
  txId: string
) {
  const { transaction } = await runQuery(this.client, queryRawTransaction, {
    txHash: hexToBytea(txId)
  })
  return transaction[0]?.encoded_hex ?? undefined
}

function toChaingraphBlock(
  block: { hash: string; height: string; timestamp: string } | undefined
): ChaingraphBlock | undefined {
  if (!block) return undefined
  return {
    hash: byteaToHex(block.hash),
    height: Number(block.height),
    timestamp: Number(block.timestamp)
  }
}

export async function getLatestBlock(
  this: ChaingraphClient,
  onMissingCapability?: (flag: keyof ChaingraphCapabilities) => void
): Promise<ChaingraphBlock | undefined> {
  const node = await this.resolveNode()
  if (!node) {
    const { block } = await runQuery(this.client, queryLatestBlock, {})
    return toChaingraphBlock(block[0])
  }

  const { nodeBlockHeight } = await this.getCapabilities()
  if (nodeBlockHeight) {
    try {
      const data = await runQuery(this.client, queryLatestBlockForNodeFast, { node: node.name })
      const rawBlock = data.node[0]?.accepted_blocks[0]?.block ?? undefined
      return toChaingraphBlock(rawBlock)
    } catch (error) {
      if (!isMissingFieldError(error, NODE_BLOCK_HEIGHT_FIELD)) throw error
      onMissingCapability?.('nodeBlockHeight')
    }
  }

  const { block } = await runQuery(this.client, queryLatestBlockForNode, { node: node.name })
  return toChaingraphBlock(block[0])
}
