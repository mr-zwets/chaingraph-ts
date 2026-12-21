import { describe, expect, it, vi } from 'vitest'
import { ChaingraphClient, type ChaingraphClientOptions } from '../src/index.js'

// Node resolution is tested offline: it decides which network's results a caller gets, and a
// live multi-network instance is not something to depend on for that.
function clientWithNodes(
  names: string[],
  options?: ChaingraphClientOptions,
  behaviour: 'ok' | 'fail' = 'ok'
) {
  const chaingraphClient = new ChaingraphClient("https://example.invalid/v1/graphql", options)
  const node = names.map((name, index) => ({ name, internal_id: index + 1 }))
  const query = vi.fn(() => ({
    toPromise: async () => {
      if (behaviour === 'fail') return { error: new Error('instance unreachable') }
      return { data: { node } }
    }
  }))
  chaingraphClient.client.query = query as never
  return { chaingraphClient, query }
}

describe('node resolution', () => {
  it('uses the only node an instance indexes', async () => {
    const { chaingraphClient } = clientWithNodes(['graph-mainnet'])

    expect(await chaingraphClient.resolveNode()).toEqual({ name: 'graph-mainnet', internalId: 1 })
  })

  it('matches a differently named node by network', async () => {
    const { chaingraphClient } = clientWithNodes(
      ['graph-mainnet', 'graph-chipnet'], { network: 'mainnet' }
    )

    expect((await chaingraphClient.resolveNode())?.name).toEqual('graph-mainnet')
  })

  it('throws when several networks are indexed and none was picked', async () => {
    const { chaingraphClient } = clientWithNodes(['bchn-mainnet', 'bchn-testnet', 'bchn-chipnet'])

    await expect(chaingraphClient.resolveNode()).rejects.toThrow(/several networks/)
  })

  it('names the available nodes when the requested network is absent', async () => {
    const { chaingraphClient } = clientWithNodes(['bchn-mainnet'], { network: 'chipnet' })

    await expect(chaingraphClient.resolveNode()).rejects.toThrow(
      /indexes no 'chipnet' node, it indexes: bchn-mainnet/
    )
  })

  it('rejects an explicit node name the instance does not have', async () => {
    const { chaingraphClient } = clientWithNodes(
      ['graph-mainnet'], { nodeName: 'bchn-mainnet' }
    )

    await expect(chaingraphClient.resolveNode()).rejects.toThrow(/no node named 'bchn-mainnet'/)
  })

  it('looks the nodes up once and caches the answer', async () => {
    const { chaingraphClient, query } = clientWithNodes(['graph-mainnet'])

    await chaingraphClient.resolveNode()
    await chaingraphClient.resolveNode()

    expect(query).toHaveBeenCalledTimes(1)
  })

  it('raises a failed lookup rather than degrading to unscoped queries', async () => {
    const { chaingraphClient } = clientWithNodes(['graph-mainnet'], {}, 'fail')

    await expect(chaingraphClient.resolveNode()).rejects.toThrow(/instance unreachable/)
  })

  it('does not cache a lookup that failed', async () => {
    const { chaingraphClient, query } = clientWithNodes(['graph-mainnet'], {}, 'fail')

    await expect(chaingraphClient.resolveNode()).rejects.toThrow()
    await expect(chaingraphClient.resolveNode()).rejects.toThrow()

    expect(query).toHaveBeenCalledTimes(2)
  })

  it('falls back to a configured node name when the lookup fails', async () => {
    const { chaingraphClient } = clientWithNodes(
      ['graph-mainnet'], { nodeName: 'graph-mainnet' }, 'fail'
    )

    expect(await chaingraphClient.resolveNode()).toEqual({ name: 'graph-mainnet' })
  })

  it('resolves to undefined only when the instance indexes no nodes', async () => {
    const { chaingraphClient } = clientWithNodes([])

    expect(await chaingraphClient.resolveNode()).toBeUndefined()
  })

  it('does not let a stale concurrent failure wipe a newer in-flight lookup', async () => {
    const chaingraphClient = new ChaingraphClient('https://example.invalid/v1/graphql')
    let rejectFirst!: (err: Error) => void
    let resolveSecond!: (value: { data: { node: { name: string; internal_id: number }[] } }) => void
    let calls = 0

    chaingraphClient.client.query = vi.fn(() => {
      calls++
      if (calls === 1) {
        return {
          toPromise: () => new Promise((_, reject) => { rejectFirst = reject })
        }
      }
      return {
        toPromise: () => new Promise(resolve => { resolveSecond = resolve })
      }
    }) as never

    // Resolve the exact microtask interleaving where a stale concurrent failure finishes AFTER a
    // newer lookup has already started:
    // - rejectFirst rejects toPromise() -> runQuery (tick 1) -> lookUpNode/pending1 (tick 2).
    // - When pending1 rejects on tick 2, firstA's catch is queued (tick 3a).
    // - On tick 2 (after pending1 rejects, before tick 3a runs), we queue `second` (tick 3b) and
    //   then call firstB while this.resolvedNode is still pending1, queueing firstB's catch (tick 3c).
    // - Tick 3a clears this.resolvedNode; tick 3b starts call #2 (pending2); tick 3c runs firstB's
    //   catch with stale pending1 — without `this.resolvedNode === pending`, tick 3c wipes pending2.
    const firstA = chaingraphClient.resolveNode().catch(err => err)
    let second!: ReturnType<ChaingraphClient['resolveNode']>

    rejectFirst(new Error('transient outage'))
    await Promise.resolve()
    await Promise.resolve()
    queueMicrotask(() => {
      second = chaingraphClient.resolveNode()
    })
    const firstB = chaingraphClient.resolveNode().catch(err => err)

    expect(await firstA).toBeInstanceOf(Error)
    expect(await firstB).toBeInstanceOf(Error)

    // A third caller must join `second` (pending2) rather than triggering a third lookup
    const third = chaingraphClient.resolveNode()
    expect(calls).toEqual(2)

    resolveSecond({ data: { node: [{ name: 'graph-mainnet', internal_id: 1 }] } })
    expect(await second).toEqual({ name: 'graph-mainnet', internalId: 1 })
    expect(await third).toEqual({ name: 'graph-mainnet', internalId: 1 })
  })
})
