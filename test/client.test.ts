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

const sampleSubscription = graphql(`subscription SampleNodeSub {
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
      sampleSubscription,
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

  it('never retries mutations even when a custom retryIf returns true', async () => {
    let mutationAttempts = 0
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '')
      if (body.includes('ChaingraphNodes')) {
        return new Response(JSON.stringify({ data: { node: [{ name: 'mainnet', internal_id: 1 }] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      mutationAttempts++
      throw new TypeError('timeout after broadcast')
    }))

    try {
      const client = new ChaingraphClient('https://example.invalid/v1/graphql', {
        retry: { initialDelayMs: 1, maxDelayMs: 5, retryIf: () => true }
      })
      await expect(client.sendRawTransaction('0200')).rejects.toBeInstanceOf(ChaingraphQueryError)
      expect(mutationAttempts).toEqual(1)
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })

  it('normalizes http(s) URLs to ws(s) for the websocket client unless overridden', async () => {
    const seenUrls: string[] = []
    let onAck!: () => void
    class FakeWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = FakeWebSocket.OPEN
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onclose: ((event: unknown) => void) | null = null
      constructor(url: string) {
        seenUrls.push(url)
        queueMicrotask(() => this.onopen?.())
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as { type: string }
        if (msg.type === 'connection_init') {
          this.onmessage?.({ data: JSON.stringify({ type: 'connection_ack' }) })
          onAck()
        }
      }
      close(code = 1000, reason = '') {
        this.readyState = FakeWebSocket.CLOSED
        this.onclose?.({ code, reason })
      }
    }

    for (const [url, wsOptions] of [
      ['HTTPS://example.invalid/v1/graphql', {}],
      ['http://localhost:8088/v1/graphql', {}],
      ['https://example.invalid/v1/graphql', { url: 'wss://custom.invalid/ws' }]
    ] as const) {
      const acked = new Promise<void>(resolve => { onAck = resolve })
      const client = new ChaingraphClient(url, {
        wsOptions: { ...wsOptions, webSocketImpl: FakeWebSocket, shouldRetry: () => false }
      })
      const sub = client.subscribe(sampleSubscription, {}).subscribe(() => {})
      await acked
      sub.unsubscribe()
      await client.close()
    }

    expect(seenUrls).toEqual([
      'wss://example.invalid/v1/graphql',
      'ws://localhost:8088/v1/graphql',
      'wss://custom.invalid/ws'
    ])
  })

  it('resolves close() cleanly even when no subscription was opened', async () => {
    const client = new ChaingraphClient('https://example.invalid/v1/graphql')
    await expect(client.close()).resolves.toBeUndefined()
  })

  it('deduplicates concurrent identical runQuery calls without caching settled results', async () => {
    const client = new ChaingraphClient('https://example.invalid/v1/graphql')
    let calls = 0
    let resolveFirst!: (value: { data: { node: { name: string }[] } }) => void

    client.client.query = vi.fn(() => {
      calls++
      if (calls === 1) {
        return { toPromise: () => new Promise(resolve => { resolveFirst = resolve }) }
      }
      return { toPromise: async () => ({ data: { node: [{ name: `call-${calls}` }] } }) }
    }) as never

    // Two concurrent identical calls (even with different variable key order) share 1 request
    const p1 = client.runQuery(sampleQuery, { a: 1, b: 2 } as Record<string, unknown>)
    const p2 = client.runQuery(sampleQuery, { b: 2, a: 1 } as Record<string, unknown>)
    // { fresh: true } bypasses deduplication
    const fresh = await client.runQuery(
      sampleQuery,
      { a: 1, b: 2 } as Record<string, unknown>,
      { fresh: true }
    )
    expect(calls).toEqual(2)
    expect(fresh).toEqual({ node: [{ name: 'call-2' }] })

    resolveFirst({ data: { node: [{ name: 'shared' }] } })
    expect(await p1).toEqual({ node: [{ name: 'shared' }] })
    expect(await p2).toEqual({ node: [{ name: 'shared' }] })

    // After settlement, a subsequent call issues a new request (no stale caching)
    const after = await client.runQuery(sampleQuery, { a: 1, b: 2 } as Record<string, unknown>)
    expect(calls).toEqual(3)
    expect(after).toEqual({ node: [{ name: 'call-3' }] })
  })

  it('cleans up failed in-flight runQuery entries, bypasses dedup for context, and distinguishes Dates', async () => {
    const client = new ChaingraphClient('https://example.invalid/v1/graphql')
    let calls = 0
    let resolveFail!: (value: { error: CombinedError }) => void

    client.client.query = vi.fn((_doc: unknown, vars: Record<string, unknown>) => {
      calls++
      if (calls === 1) {
        return { toPromise: () => new Promise(resolve => { resolveFail = resolve }) }
      }
      return {
        toPromise: async () => ({ data: { node: [{ name: `call-${calls}-${String(vars.when ?? '')}` }] } })
      }
    }) as never

    // Two concurrent failing calls share 1 request, both reject, and the next call retries fresh
    const f1 = client.runQuery(sampleQuery, {} as Record<string, unknown>).catch(e => e)
    const f2 = client.runQuery(sampleQuery, {} as Record<string, unknown>).catch(e => e)
    resolveFail({ error: new CombinedError({ networkError: new Error('boom') }) })
    expect(await f1).toBeInstanceOf(ChaingraphQueryError)
    expect(await f2).toBeInstanceOf(ChaingraphQueryError)
    expect(calls).toEqual(1)

    // Subsequent call after failure runs fresh
    expect(await client.runQuery(sampleQuery, {} as Record<string, unknown>)).toEqual({
      node: [{ name: 'call-2-' }]
    })

    // Different Date instances must not collide into the same dedup key
    const [d1, d2] = await Promise.all([
      client.runQuery(sampleQuery, { when: new Date('2026-01-01T00:00:00Z') } as Record<string, unknown>),
      client.runQuery(sampleQuery, { when: new Date('2026-01-02T00:00:00Z') } as Record<string, unknown>)
    ])
    expect(d1).not.toEqual(d2)

    // Per-call context bypasses deduplication
    const beforeContextCalls = calls
    await Promise.all([
      client.runQuery(sampleQuery, {} as Record<string, unknown>, {
        context: { requestPolicy: 'network-only' }
      }),
      client.runQuery(sampleQuery, {} as Record<string, unknown>, {
        context: { requestPolicy: 'network-only' }
      })
    ])
    expect(calls - beforeContextCalls).toEqual(2)

    // Circular variables never throw synchronously; fall back cleanly to async query execution
    const circular: Record<string, unknown> = {}
    circular.self = circular
    await expect(client.runQuery(sampleQuery, circular)).resolves.toBeDefined()
  })
})
