import { describe, expect, it, vi } from 'vitest'
import { CombinedError } from '@urql/core'
import type { DocumentNode } from 'graphql'
import { ChaingraphClient, type ChaingraphClientOptions } from '../src/index.js'
import { operationName } from '../src/runQuery.js'

const tokenCategory = 'bb'.repeat(32)
const p2pkhBytecode = '76a9143fe055ae1ea27a26fa9eb52beeea22b50b68628a88ac'

function rawTokenUtxo(index: number) {
  return {
    transaction_hash: `\\x${index.toString(16).padStart(64, '0')}`,
    output_index: '0',
    value_satoshis: '1000',
    locking_bytecode: `\\x${p2pkhBytecode}`,
    token_category: `\\x${tokenCategory}`,
    fungible_token_amount: '500',
    nonfungible_token_commitment: null,
    nonfungible_token_capability: null
  }
}

function makeClient(
  handler: (op: string, vars: Record<string, unknown>) => { data?: unknown; error?: Error },
  options?: ChaingraphClientOptions
) {
  const chaingraphClient = new ChaingraphClient('https://example.invalid/v1/graphql', options)
  const query = vi.fn((doc: DocumentNode, vars: Record<string, unknown>) => ({
    toPromise: async () => handler(operationName(doc), vars)
  }))
  chaingraphClient.client.query = query as never
  return { chaingraphClient, query }
}

describe('getCapabilities', () => {
  it('detects both fork capabilities in one cached introspection query', async () => {
    const { chaingraphClient, query } = makeClient(op => {
      expect(op).toEqual('ChaingraphCapabilities')
      return {
        data: {
          queryRoot: { fields: [{ name: 'output' }, { name: 'unspent_output' }] },
          nodeBlock: { fields: [{ name: 'block_internal_id' }, { name: 'block_height' }] }
        }
      }
    })

    const [a, b] = await Promise.all([
      chaingraphClient.getCapabilities(),
      chaingraphClient.getCapabilities()
    ])

    expect(a).toEqual({ unspentOutput: true, nodeBlockHeight: true })
    expect(b).toEqual({ unspentOutput: true, nodeBlockHeight: true })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('skips introspection completely when both capabilities are explicitly configured', async () => {
    const { chaingraphClient, query } = makeClient(() => {
      throw new Error('should not query')
    }, { capabilities: { unspentOutput: false, nodeBlockHeight: true } })

    expect(await chaingraphClient.getCapabilities()).toEqual({
      unspentOutput: false,
      nodeBlockHeight: true
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('warns once on concurrent transient introspection failures and retries next call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let calls = 0
    try {
      const { chaingraphClient } = makeClient(() => {
        calls++
        if (calls === 1) {
          return { error: new CombinedError({ networkError: new Error('network hiccup') }) }
        }
        return {
          data: {
            queryRoot: { fields: [{ name: 'unspent_output' }] },
            nodeBlock: { fields: [] }
          }
        }
      })

      const [a, b] = await Promise.all([
        chaingraphClient.getCapabilities(),
        chaingraphClient.getCapabilities()
      ])
      expect(a).toEqual({ unspentOutput: false, nodeBlockHeight: false })
      expect(b).toEqual({ unspentOutput: false, nodeBlockHeight: false })
      expect(warn).toHaveBeenCalledTimes(1)

      expect(await chaingraphClient.getCapabilities()).toEqual({
        unspentOutput: true,
        nodeBlockHeight: false
      })
      expect(calls).toEqual(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('caches false without retrying when introspection fails with a deterministic GraphQL error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let calls = 0
    try {
      const { chaingraphClient } = makeClient(() => {
        calls++
        return {
          error: new CombinedError({
            graphQLErrors: [new Error('introspection is disabled')]
          })
        }
      })

      expect(await chaingraphClient.getCapabilities()).toEqual({
        unspentOutput: false,
        nodeBlockHeight: false
      })
      expect(await chaingraphClient.getCapabilities()).toEqual({
        unspentOutput: false,
        nodeBlockHeight: false
      })
      expect(calls).toEqual(1)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('handles null queryRoot and nodeBlock introspection results cleanly', async () => {
    const { chaingraphClient } = makeClient(() => ({
      data: { queryRoot: null, nodeBlock: null }
    }))

    expect(await chaingraphClient.getCapabilities()).toEqual({
      unspentOutput: false,
      nodeBlockHeight: false
    })
  })

  it('uses node_block.block_height for getLatestBlock and downgrades on missing-field error', async () => {
    const ops: string[] = []
    let failFast = false
    const { chaingraphClient } = makeClient(op => {
      ops.push(op)
      if (op === 'ChaingraphNodes') return { data: { node: [{ name: 'bchn-chipnet', internal_id: 2 }] } }
      if (op === 'ChaingraphCapabilities') {
        return {
          data: {
            queryRoot: { fields: [] },
            nodeBlock: { fields: [{ name: 'block_height' }] }
          }
        }
      }
      if (op === 'LatestBlockForNodeFast') {
        if (failFast) {
          return {
            error: new CombinedError({
              graphQLErrors: [
                new Error("field 'block_height' not found in type: 'node_block_order_by'")
              ]
            })
          }
        }
        return {
          data: {
            node: [{
              accepted_blocks: [{
                block: { hash: `\\x${'aa'.repeat(32)}`, height: '250000', timestamp: '1700000001' }
              }]
            }]
          }
        }
      }
      if (op === 'LatestBlockForNode') {
        return {
          data: {
            block: [{ hash: `\\x${'bb'.repeat(32)}`, height: '250001', timestamp: '1700000600' }]
          }
        }
      }
      throw new Error(`unexpected op ${op}`)
    })

    expect(await chaingraphClient.getLatestBlock()).toEqual({
      hash: 'aa'.repeat(32),
      height: 250000,
      timestamp: 1700000001
    })

    // Simulate blue/green switch to a stock instance lacking block_height
    failFast = true
    expect(await chaingraphClient.getLatestBlock()).toEqual({
      hash: 'bb'.repeat(32),
      height: 250001,
      timestamp: 1700000600
    })
    expect(await chaingraphClient.getCapabilities()).toEqual({
      unspentOutput: false,
      nodeBlockHeight: false
    })

    // Subsequent call goes straight to stock LatestBlockForNode without trying fast path again
    ops.length = 0
    expect(await chaingraphClient.getBlockHeight()).toEqual(250001)
    expect(ops).toEqual(['LatestBlockForNode'])
  })

  it('uses unspent_output for getUtxosForTokenCategory and downgrades on missing-root error', async () => {
    const ops: string[] = []
    let failFast = false
    const { chaingraphClient } = makeClient((op, vars) => {
      ops.push(op)
      if (op === 'ChaingraphNodes') return { data: { node: [{ name: 'graph-mainnet', internal_id: 1 }] } }
      if (op === 'ChaingraphCapabilities') {
        return {
          data: {
            queryRoot: { fields: [{ name: 'unspent_output' }] },
            nodeBlock: { fields: [] }
          }
        }
      }
      if (op === 'TokenUtxosFromUnspentOutput') {
        expect(vars.tokenCategory).toEqual(`\\x${tokenCategory}`)
        if (failFast) {
          return {
            error: new CombinedError({
              graphQLErrors: [new Error("field 'unspent_output' not found in type: 'query_root'")]
            })
          }
        }
        return { data: { unspent_output: [rawTokenUtxo(1)] } }
      }
      if (op === 'TokenUtxosFilteredByNode') {
        return { data: { output: [rawTokenUtxo(2)] } }
      }
      throw new Error(`unexpected op ${op}`)
    })

    const fast = await chaingraphClient.getUtxosForTokenCategory(tokenCategory)
    expect(fast).toHaveLength(1)
    expect(fast[0].token_category).toEqual(tokenCategory)
    expect(fast[0].transaction_hash).toEqual((1).toString(16).padStart(64, '0'))

    // Simulate blue/green switch to a stock instance lacking unspent_output
    failFast = true
    const fallback = await chaingraphClient.getUtxosForTokenCategory(tokenCategory)
    expect(fallback).toHaveLength(1)
    expect(fallback[0].transaction_hash).toEqual((2).toString(16).padStart(64, '0'))
    expect(await chaingraphClient.getCapabilities()).toEqual({
      unspentOutput: false,
      nodeBlockHeight: false
    })

    // Next call skips unspent_output directly
    ops.length = 0
    await chaingraphClient.getUtxosForTokenCategory(tokenCategory)
    expect(ops).toEqual(['TokenUtxosFilteredByNode'])
  })

  it('downgrades an explicitly configured capability override without clobbering the other flag', async () => {
    const ops: string[] = []
    const { chaingraphClient } = makeClient(op => {
      ops.push(op)
      if (op === 'ChaingraphNodes') return { data: { node: [{ name: 'graph-mainnet', internal_id: 1 }] } }
      if (op === 'TokenUtxosFromUnspentOutput') {
        return {
          error: new CombinedError({
            graphQLErrors: [new Error("field 'unspent_output' not found in type: 'query_root'")]
          })
        }
      }
      if (op === 'TokenUtxosFilteredByNode') {
        return { data: { output: [rawTokenUtxo(5)] } }
      }
      throw new Error(`unexpected op ${op}`)
    }, { capabilities: { unspentOutput: true, nodeBlockHeight: true } })

    const utxos = await chaingraphClient.getUtxosForTokenCategory(tokenCategory)
    expect(utxos).toHaveLength(1)
    // unspentOutput is now downgraded despite the explicit override, while nodeBlockHeight stays true
    expect(await chaingraphClient.getCapabilities()).toEqual({
      unspentOutput: false,
      nodeBlockHeight: true
    })

    ops.length = 0
    await chaingraphClient.getUtxosForTokenCategory(tokenCategory)
    expect(ops).toEqual(['TokenUtxosFilteredByNode'])
  })

  it('paginates getUtxosForTokenCategory with keyset cursors across multiple pages', async () => {
    const cursors: Array<{ afterTransactionHash: unknown; afterOutputIndex: unknown }> = []
    const page1 = Array.from({ length: 1000 }, (_, i) => rawTokenUtxo(i + 1))
    const page2 = [rawTokenUtxo(1001)]
    let pageCalls = 0

    const { chaingraphClient } = makeClient((op, vars) => {
      if (op === 'ChaingraphNodes') return { data: { node: [{ name: 'graph-mainnet', internal_id: 1 }] } }
      if (op === 'TokenUtxosFilteredByNode') {
        cursors.push({
          afterTransactionHash: vars.afterTransactionHash,
          afterOutputIndex: vars.afterOutputIndex
        })
        return { data: { output: pageCalls++ === 0 ? page1 : page2 } }
      }
      throw new Error(`unexpected op ${op}`)
    }, { capabilities: { unspentOutput: false, nodeBlockHeight: false } })

    const utxos = await chaingraphClient.getUtxosForTokenCategory(tokenCategory)
    expect(utxos).toHaveLength(1001)
    expect(cursors).toEqual([
      { afterTransactionHash: '\\x', afterOutputIndex: '-1' },
      { afterTransactionHash: `\\x${(1000).toString(16).padStart(64, '0')}`, afterOutputIndex: '0' }
    ])
  })

  it('uses TokenUtxosUnfiltered when filterReplaced is false', async () => {
    const ops: string[] = []
    const { chaingraphClient } = makeClient(op => {
      ops.push(op)
      return { data: { output: [rawTokenUtxo(3)] } }
    })

    const utxos = await chaingraphClient.getUtxosForTokenCategory(tokenCategory, {
      filterReplaced: false
    })
    expect(ops).toEqual(['TokenUtxosUnfiltered'])
    expect(utxos).toHaveLength(1)
  })
})
