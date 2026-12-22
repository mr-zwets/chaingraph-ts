import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { hexToBin, lockingBytecodeToCashAddress } from '@bitauth/libauth'
import { Kind, print, type DocumentNode } from 'graphql'
import {
  ChaingraphClient,
  ChaingraphQueryError,
  type ChaingraphClientOptions,
  type ChaingraphUtxo
} from '../src/index.js'
import { mutationSendRawTransaction } from '../src/queries.js'
import { operationName } from '../src/runQuery.js'

const p2pkhBytecode = '76a9143fe055ae1ea27a26fa9eb52beeea22b50b68628a88ac'
const p2sh32Bytecode = 'aa20000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f87'

type MockHandler = (opName: string, variables: Record<string, unknown>) => unknown

function mockClient(handler: MockHandler, options?: ChaingraphClientOptions) {
  const chaingraphClient = new ChaingraphClient('https://example.invalid/v1/graphql', options)
  const query = vi.fn((doc: DocumentNode, variables: Record<string, unknown>) => ({
    toPromise: async () => ({ data: handler(operationName(doc), variables) })
  }))
  const mutation = vi.fn((doc: DocumentNode, variables: Record<string, unknown>) => ({
    toPromise: async () => ({ data: handler(operationName(doc), variables) })
  }))
  chaingraphClient.client.query = query as never
  chaingraphClient.client.mutation = mutation as never
  return { chaingraphClient, query, mutation }
}

function rawUtxo(overrides: Partial<ChaingraphUtxo> = {}): ChaingraphUtxo {
  return {
    transaction_hash: `\\x${'aa'.repeat(32)}`,
    output_index: '0',
    value_satoshis: '5000',
    locking_bytecode: `\\x${p2pkhBytecode}`,
    token_category: null,
    fungible_token_amount: null,
    nonfungible_token_commitment: null,
    nonfungible_token_capability: null,
    ...overrides
  }
}

describe('ChaingraphClient helper methods', () => {
  it('queries P2SH32 UTXOs with a 25-byte prefix and full bytecode, stripping \\x from results', async () => {
    const calls: Array<{ op: string; vars: Record<string, unknown> }> = []
    const { chaingraphClient } = mockClient((op, vars) => {
      calls.push({ op, vars })
      if (op === 'ChaingraphNodes') return { node: [{ name: 'graph-mainnet', internal_id: 1 }] }
      if (op === 'UtxosFilteredByNode') {
        return {
          search_output: [
            rawUtxo({
              locking_bytecode: `\\x${p2sh32Bytecode}`,
              token_category: `\\x${'bb'.repeat(32)}`,
              fungible_token_amount: '100',
              nonfungible_token_commitment: '\\x0102',
              nonfungible_token_capability: 'mutable'
            })
          ]
        }
      }
      throw new Error(`unexpected op ${op}`)
    })

    const utxos = await chaingraphClient.getUtxosForLockingBytecode(p2sh32Bytecode)

    expect(calls[1]).toEqual({
      op: 'UtxosFilteredByNode',
      vars: {
        lockingBytecodeHexes: `{${p2sh32Bytecode.slice(0, 50)}}`,
        lockingBytecode: `\\x${p2sh32Bytecode}`,
        node: 'graph-mainnet',
        limit: 1000,
        afterTransactionHash: '\\x',
        afterOutputIndex: '-1'
      }
    })
    expect(utxos).toEqual([
      {
        transaction_hash: 'aa'.repeat(32),
        output_index: '0',
        value_satoshis: '5000',
        locking_bytecode: p2sh32Bytecode,
        token_category: 'bb'.repeat(32),
        fungible_token_amount: '100',
        nonfungible_token_commitment: '0102',
        nonfungible_token_capability: 'mutable'
      }
    ])
  })

  it('preserves null token fields on plain BCH UTXOs', async () => {
    const { chaingraphClient } = mockClient(op => {
      if (op === 'ChaingraphNodes') return { node: [{ name: 'graph-mainnet', internal_id: 1 }] }
      return { search_output: [rawUtxo()] }
    })

    const [utxo] = await chaingraphClient.getUtxosForLockingBytecode(p2pkhBytecode)

    expect(utxo.token_category).toBeNull()
    expect(utxo.nonfungible_token_commitment).toBeNull()
  })

  it('decodes a CashAddress in getUtxosForAddress and rejects invalid addresses', async () => {
    const encoded = lockingBytecodeToCashAddress({ bytecode: hexToBin(p2pkhBytecode) })
    if (typeof encoded === 'string') throw new Error(encoded)

    const { chaingraphClient } = mockClient(op => {
      if (op === 'ChaingraphNodes') return { node: [{ name: 'graph-mainnet', internal_id: 1 }] }
      return { search_output: [rawUtxo()] }
    })

    const utxos = await chaingraphClient.getUtxosForAddress(encoded.address)
    expect(utxos).toHaveLength(1)
    expect(utxos[0].locking_bytecode).toEqual(p2pkhBytecode)

    await expect(chaingraphClient.getUtxosForAddress('not-a-cashaddress')).rejects.toThrow()
  })

  it('uses the unfiltered query when filterReplaced is false or when no nodes exist', async () => {
    const ops: string[] = []
    const { chaingraphClient } = mockClient(op => {
      ops.push(op)
      return { search_output: [] }
    }, { filterReplaced: false })

    await chaingraphClient.getUtxosForLockingBytecode(p2pkhBytecode)
    expect(ops).toEqual(['UtxosUnfiltered'])

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const noNodeOps: string[] = []
      const { chaingraphClient: noNodeClient } = mockClient(op => {
        noNodeOps.push(op)
        if (op === 'ChaingraphNodes') return { node: [] }
        return { search_output: [] }
      })
      await noNodeClient.getUtxosForLockingBytecode(p2pkhBytecode)
      expect(noNodeOps).toEqual(['ChaingraphNodes', 'UtxosUnfiltered'])
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('allows per-call filterReplaced to override client filterReplaced', async () => {
    const ops: string[] = []
    const { chaingraphClient } = mockClient(op => {
      ops.push(op)
      if (op === 'ChaingraphNodes') return { node: [{ name: 'graph-mainnet', internal_id: 1 }] }
      return { search_output: [] }
    }, { filterReplaced: false })

    await chaingraphClient.getUtxosForLockingBytecode(p2pkhBytecode, { filterReplaced: true })
    expect(ops).toEqual(['ChaingraphNodes', 'UtxosFilteredByNode'])
  })

  it('fetches a raw transaction or returns undefined when absent', async () => {
    const txid = '11'.repeat(32)
    const { chaingraphClient } = mockClient((op, vars) => {
      expect(op).toEqual('RawTransaction')
      if (vars.txHash === `\\x${txid}`) return { transaction: [{ encoded_hex: '02000000' }] }
      return { transaction: [] }
    })

    expect(await chaingraphClient.getRawTransaction(txid)).toEqual('02000000')
    expect(await chaingraphClient.getRawTransaction('22'.repeat(32))).toBeUndefined()
  })

  it('broadcasts through the resolved node internalId and strips \\x from transaction_hash', async () => {
    let sentVars: Record<string, unknown> | undefined
    const { chaingraphClient } = mockClient((op, vars) => {
      if (op === 'ChaingraphNodes') {
        return {
          node: [
            { name: 'bchn-mainnet', internal_id: 1 },
            { name: 'bchn-chipnet', internal_id: 3 }
          ]
        }
      }
      if (op === 'SendRawTransaction') {
        sentVars = vars
        return {
          send_transaction: {
            transaction_hash: `\\x${'cc'.repeat(32)}`,
            validation_error_message: null,
            validation_success: true,
            transmission_error_message: null,
            transmission_success: true
          }
        }
      }
      throw new Error(`unexpected op ${op}`)
    }, { network: 'chipnet' })

    const res = await chaingraphClient.sendRawTransaction('02000000')

    expect(sentVars).toEqual({ rawTransactionHex: '02000000', nodeInternalId: 3 })
    expect(res.send_transaction.transaction_hash).toEqual('cc'.repeat(32))
  })

  it('raises the underlying lookup error on sendRawTransaction even when nodeName is set', async () => {
    const chaingraphClient = new ChaingraphClient('https://example.invalid/v1/graphql', {
      nodeName: 'bchn-chipnet'
    })
    const query = vi.fn(() => ({
      toPromise: async () => ({ error: new Error('node table unreachable') })
    }))
    const mutation = vi.fn()
    chaingraphClient.client.query = query as never
    chaingraphClient.client.mutation = mutation as never

    const err = await chaingraphClient.sendRawTransaction('02000000').catch(e => e)
    expect(err).toBeInstanceOf(ChaingraphQueryError)
    expect(err.message).toMatch(/node table unreachable/)
    expect(mutation).not.toHaveBeenCalled()
  })

  it('recovers internalId for sendRawTransaction after a transient node outage during reads', async () => {
    let nodeCalls = 0
    let sentVars: Record<string, unknown> | undefined
    const chaingraphClient = new ChaingraphClient('https://example.invalid/v1/graphql', {
      nodeName: 'bchn-chipnet'
    })
    chaingraphClient.client.query = vi.fn((doc: DocumentNode) => ({
      toPromise: async () => {
        const op = operationName(doc)
        if (op === 'ChaingraphNodes') {
          nodeCalls++
          if (nodeCalls === 1) return { error: new Error('temporary outage') }
          return { data: { node: [{ name: 'bchn-chipnet', internal_id: 3 }] } }
        }
        return { data: { search_output: [] } }
      }
    })) as never
    chaingraphClient.client.mutation = vi.fn((_doc: DocumentNode, vars: Record<string, unknown>) => ({
      toPromise: async () => {
        sentVars = vars
        return {
          data: {
            send_transaction: {
              transaction_hash: `\\x${'ee'.repeat(32)}`,
              validation_error_message: null,
              validation_success: true,
              transmission_error_message: null,
              transmission_success: true
            }
          }
        }
      }
    })) as never

    // Read falls back to configured nodeName during transient outage without caching the failure
    expect(await chaingraphClient.getUtxosForLockingBytecode(p2pkhBytecode)).toEqual([])
    // Subsequent broadcast retries node lookup, recovers internalId 3, and broadcasts to it
    const res = await chaingraphClient.sendRawTransaction('02000000')
    expect(nodeCalls).toEqual(2)
    expect(sentVars).toEqual({ rawTransactionHex: '02000000', nodeInternalId: 3 })
    expect(res.send_transaction.transaction_hash).toEqual('ee'.repeat(32))
  })

  it('defaults sendRawTransaction to nodeInternalId 1 only when the instance exposes no nodes', async () => {
    let sentVars: Record<string, unknown> | undefined
    const { chaingraphClient } = mockClient((op, vars) => {
      if (op === 'ChaingraphNodes') return { node: [] }
      if (op === 'SendRawTransaction') {
        sentVars = vars
        return {
          send_transaction: {
            transaction_hash: null,
            validation_error_message: 'bad tx',
            validation_success: false,
            transmission_error_message: null,
            transmission_success: false
          }
        }
      }
      throw new Error(`unexpected op ${op}`)
    })

    const res = await chaingraphClient.sendRawTransaction('02000000')
    expect(sentVars).toEqual({ rawTransactionHex: '02000000', nodeInternalId: 1 })
    expect(res.send_transaction.transaction_hash).toBeNull()
  })

  it('paginates UTXOs using keyset cursors across multiple full pages', async () => {
    const cursors: Array<{ afterTransactionHash: unknown; afterOutputIndex: unknown }> = []
    const page1 = Array.from({ length: 1000 }, (_, i) => rawUtxo({
      transaction_hash: `\\x${i.toString(16).padStart(64, '0')}`,
      output_index: '0'
    }))
    const page2 = [
      rawUtxo({
        transaction_hash: `\\x${(999).toString(16).padStart(64, '0')}`,
        output_index: '1'
      })
    ]
    let pageCalls = 0
    const { chaingraphClient } = mockClient((op, vars) => {
      if (op === 'ChaingraphNodes') return { node: [{ name: 'graph-mainnet', internal_id: 1 }] }
      cursors.push({
        afterTransactionHash: vars.afterTransactionHash,
        afterOutputIndex: vars.afterOutputIndex
      })
      return { search_output: pageCalls++ === 0 ? page1 : page2 }
    })

    const utxos = await chaingraphClient.getUtxosForLockingBytecode(p2pkhBytecode)

    expect(utxos).toHaveLength(1001)
    expect(cursors).toEqual([
      { afterTransactionHash: '\\x', afterOutputIndex: '-1' },
      { afterTransactionHash: `\\x${(999).toString(16).padStart(64, '0')}`, afterOutputIndex: '0' }
    ])
  })

  it('reads block height scoped to the resolved node, or unfiltered when no nodes exist', async () => {
    const { chaingraphClient } = mockClient((op, vars) => {
      if (op === 'ChaingraphNodes') return { node: [{ name: 'graph-mainnet', internal_id: 1 }] }
      expect(op).toEqual('LatestBlockForNode')
      expect(vars).toEqual({ node: 'graph-mainnet' })
      return { block: [{ hash: `\\x${'dd'.repeat(32)}`, height: '912345', timestamp: '1700000000' }] }
    })

    expect(await chaingraphClient.getBlockHeight()).toEqual(912345)

    const { chaingraphClient: emptyClient } = mockClient(op => {
      if (op === 'ChaingraphNodes') return { node: [] }
      expect(op).toEqual('LatestBlock')
      return { block: [] }
    })

    expect(await emptyClient.getBlockHeight()).toBeUndefined()
  })
})

describe('mutationSendRawTransaction', () => {
  // gql.tada does not check declared variable types against the schema, but Hasura refuses a mismatch
  it('declares the node id variable with the type from the schema', () => {
    const schema = readFileSync(new URL('../src/generated/graphql-env.d.ts', import.meta.url), 'utf8')
    const schemaType = schema.match(/name: 'SendTransactionRequest'.*?name: 'node_internal_id'.*?kind: 'SCALAR'; name: '(\w+)'/)?.[1]
    const [operation] = (mutationSendRawTransaction as DocumentNode).definitions
    if (operation.kind !== Kind.OPERATION_DEFINITION) throw new Error('expected an operation')
    const variable = operation.variableDefinitions?.find(({ variable }) => variable.name.value === 'nodeInternalId')

    expect(schemaType).toBeDefined()
    expect(print(variable!.type)).toBe(`${schemaType}!`)
  })
})
