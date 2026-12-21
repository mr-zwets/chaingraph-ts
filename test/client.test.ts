import { describe, expect, it, vi } from 'vitest'
import { CombinedError, type Client } from '@urql/core'
import {
  ChaingraphClient,
  ChaingraphQueryError,
  ChaingraphSubscriptionError,
  graphql
} from '../src/index.js'
import { documentName, runMutation, runQuery } from '../src/runQuery.js'

const sampleQuery = graphql(`query SampleNodeQuery {
  node {
    name
  }
}`)

const sampleMutation = graphql(`mutation SampleBroadcast($hex: String!, $id: Int!) {
  send_transaction(request: { encoded_hex: $hex, node_internal_id: $id }) {
    transaction_hash
    validation_success
    transmission_success
  }
}`)

describe('runQuery and runMutation', () => {
  it('wraps urql errors into ChaingraphQueryError preserving cause and operation name', async () => {
    const combined = new CombinedError({ networkError: new Error('boom') })
    const fakeClient = {
      query: () => ({ toPromise: async () => ({ error: combined }) }),
      mutation: () => ({ toPromise: async () => ({ error: combined }) })
    } as unknown as Client

    const queryErr = await runQuery(fakeClient, sampleQuery, {}).catch(e => e)
    expect(queryErr).toBeInstanceOf(ChaingraphQueryError)
    expect(queryErr.message).toContain('SampleNodeQuery')
    expect(queryErr.cause).toBe(combined)

    const mutErr = await runMutation(fakeClient, sampleMutation, { hex: '00', id: 1 }).catch(e => e)
    expect(mutErr).toBeInstanceOf(ChaingraphQueryError)
    expect(mutErr.message).toContain('SampleBroadcast')
    expect(mutErr.cause).toBe(combined)
  })

  it('throws ChaingraphQueryError when data is absent without an error', async () => {
    const fakeClient = {
      query: () => ({ toPromise: async () => ({}) }),
      mutation: () => ({ toPromise: async () => ({}) })
    } as unknown as Client

    await expect(runQuery(fakeClient, sampleQuery, {})).rejects.toThrow(/no data returned/)
    await expect(runMutation(fakeClient, sampleMutation, { hex: '00', id: 1 })).rejects.toThrow(
      /no data returned/
    )
  })

  it('extracts operation names and falls back to anonymous for string queries', () => {
    expect(documentName(sampleQuery)).toEqual('SampleNodeQuery')
    expect(documentName('query { node { name } }')).toEqual('anonymous')
  })
})

describe('ChaingraphClient transport and subscriptions', () => {
  it('retries queries once on network error by default, and never retries mutations', async () => {
    let queryAttempts = 0
    let mutationAttempts = 0
    const originalFetch = globalThis.fetch

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '')
      if (body.includes('SendRawTransaction')) {
        mutationAttempts++
        throw new TypeError('network down')
      }
      if (body.includes('ChaingraphNodes')) {
        return new Response(JSON.stringify({ data: { node: [{ name: 'mainnet', internal_id: 1 }] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      queryAttempts++
      if (queryAttempts === 1) throw new TypeError('transient blip')
      return new Response(JSON.stringify({ data: { transaction: [{ encoded_hex: '0200' }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }))

    try {
      const client = new ChaingraphClient('https://example.invalid/v1/graphql', {
        retry: { initialDelayMs: 1, maxDelayMs: 5 }
      })

      expect(await client.getRawTransaction('aa'.repeat(32))).toEqual('0200')
      expect(queryAttempts).toEqual(2)

      await expect(client.sendRawTransaction('0200')).rejects.toBeInstanceOf(ChaingraphQueryError)
      expect(mutationAttempts).toEqual(1)
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })

  it('does not retry when retry is false', async () => {
    let attempts = 0
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempts++
      throw new TypeError('offline')
    }))

    try {
      const client = new ChaingraphClient('https://example.invalid/v1/graphql', { retry: false })
      await expect(client.getRawTransaction('aa'.repeat(32))).rejects.toBeInstanceOf(
        ChaingraphQueryError
      )
      expect(attempts).toEqual(1)
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })

  it('aborts hung requests when timeoutMs is set', async () => {
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_res, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')))
    })))

    try {
      const client = new ChaingraphClient('https://example.invalid/v1/graphql', {
        timeoutMs: 25,
        retry: false
      })
      await expect(client.getRawTransaction('aa'.repeat(32))).rejects.toBeInstanceOf(
        ChaingraphQueryError
      )
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })

  it('delivers subscription data and routes stream and callback errors to onError', async () => {
    const client = new ChaingraphClient('https://example.invalid/v1/graphql')
    let emit: ((result: { data?: { node: { name: string }[] }; error?: CombinedError }) => void) | undefined
    const unsubscribe = vi.fn()
    client.client.subscription = vi.fn(() => ({
      subscribe: (listener: NonNullable<typeof emit>) => {
        emit = listener
        return { unsubscribe }
      }
    })) as never

    const received: string[] = []
    const errors: unknown[] = []
    const sub = client.subscribeWithCallback(
      sampleQuery,
      {},
      async data => {
        if (data.node[0].name === 'throw') throw new Error('callback exploded')
        received.push(data.node[0].name)
      },
      err => errors.push(err)
    )

    emit?.({ data: { node: [{ name: 'ok' }] } })
    emit?.({ error: new CombinedError({ networkError: new Error('ws dropped') }) })
    emit?.({})
    emit?.({ data: { node: [{ name: 'throw' }] } })
    await Promise.resolve()
    await Promise.resolve()

    sub.unsubscribe()

    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(received).toEqual(['ok'])
    expect(errors).toHaveLength(3)
    expect(errors[0]).toBeInstanceOf(ChaingraphSubscriptionError)
    expect(errors[1]).toBeInstanceOf(ChaingraphSubscriptionError)
    expect((errors[2] as Error).message).toEqual('callback exploded')
  })

  it('resolves close() cleanly even when no subscription was opened', async () => {
    const client = new ChaingraphClient('https://example.invalid/v1/graphql')
    await expect(client.close()).resolves.toBeUndefined()
  })
})
