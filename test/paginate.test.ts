import { describe, expect, it, vi } from 'vitest'
import { paginate, paginateKeyset } from '../src/paginate.js'

const rows = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `${from + index}` }))

describe('paginate', () => {
  it('stops on the first short page', async () => {
    const fetchPage = vi.fn(async (limit: number, offset: number) => rows(offset, Math.min(limit, 7)))

    const result = await paginate(fetchPage, row => row.id, 10)

    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(result).toHaveLength(7)
  })

  it('keeps paging while pages come back full', async () => {
    const pages = [rows(0, 10), rows(10, 10), rows(20, 3)]
    const fetchPage = vi.fn(async (_limit: number, offset: number) => pages[offset / 10])

    const result = await paginate(fetchPage, row => row.id, 10)

    expect(fetchPage).toHaveBeenCalledTimes(3)
    expect(result).toHaveLength(23)
    expect(result[22].id).toEqual('22')
  })

  it('stops when a full page is the last one', async () => {
    const pages = [rows(0, 10), []]
    const fetchPage = vi.fn(async (_limit: number, offset: number) => pages[offset / 10])

    const result = await paginate(fetchPage, row => row.id, 10)

    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(result).toHaveLength(10)
  })

  it('drops rows that shift across a page boundary', async () => {
    // a row already seen on page one reappears on page two because new rows landed in between
    const pages = [rows(0, 10), [{ id: '9' }, ...rows(10, 2)]]
    const fetchPage = vi.fn(async (_limit: number, offset: number) => pages[offset / 10])

    const result = await paginate(fetchPage, row => row.id, 10)

    expect(result).toHaveLength(12)
    expect(result.filter(row => row.id === '9')).toHaveLength(1)
  })

  it('stops and warns if a full page produces no new rows', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fetchPage = vi.fn(async () => rows(0, 10))
      const result = await paginate(fetchPage, row => row.id, 10)

      expect(fetchPage).toHaveBeenCalledTimes(2)
      expect(result).toHaveLength(10)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no new rows/))
    } finally {
      warn.mockRestore()
    }
  })

  it('warns when a short page lands on a known Hasura row cap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fetchPage = vi.fn(async () => rows(0, 1000))
      const result = await paginate(fetchPage, row => row.id, 2000)

      expect(result).toHaveLength(1000)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/common Chaingraph row cap/))
    } finally {
      warn.mockRestore()
    }
  })

  it('warns when a page returns more rows than the requested limit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const pages = [rows(0, 12), []]
      let call = 0
      const result = await paginate(async () => pages[call++], row => row.id, 10)

      expect(result).toHaveLength(12)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/returned 12 rows for limit 10/))
    } finally {
      warn.mockRestore()
    }
  })

  it('rejects non-positive or non-integer pageSize values', async () => {
    const fetchPage = vi.fn(async () => rows(0, 1))
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(paginate(fetchPage, row => row.id, bad)).rejects.toThrow(RangeError)
      await expect(
        paginateKeyset('0', fetchPage, row => row.id, row => row.id, bad)
      ).rejects.toThrow(RangeError)
    }
    expect(fetchPage).not.toHaveBeenCalled()
  })
})

describe('paginateKeyset', () => {
  it('advances cursors without skipping rows when an earlier item disappears mid-scan', async () => {
    let dataset = Array.from({ length: 5 }, (_, i) => ({ id: i + 1 }))
    const fetchPage = vi.fn(async (limit: number, afterId: number) => {
      const page = dataset.filter(row => row.id > afterId).slice(0, limit)
      // Simulate item 1 being spent between page 1 and page 2
      if (afterId === 0) dataset = dataset.filter(row => row.id !== 1)
      return page
    })

    const result = await paginateKeyset(0, fetchPage, row => row.id, row => `${row.id}`, 2)

    expect(result.map(row => row.id)).toEqual([1, 2, 3, 4, 5])
  })

  it('stops cleanly when a full page is followed by an empty page', async () => {
    const pages = [rows(0, 5), []]
    let call = 0
    const fetchPage = vi.fn(async () => pages[call++])

    const result = await paginateKeyset('-1', fetchPage, row => row.id, row => row.id, 5)

    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(result).toHaveLength(5)
  })

  it('warns when a short keyset page lands on a known Hasura row cap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fetchPage = vi.fn(async () => rows(0, 1000))
      const result = await paginateKeyset('-1', fetchPage, row => row.id, row => row.id, 2000)

      expect(result).toHaveLength(1000)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/common Chaingraph row cap/))
    } finally {
      warn.mockRestore()
    }
  })

  it('stops and warns if a full keyset page produces no new rows', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fetchPage = vi.fn(async () => rows(0, 5))
      const result = await paginateKeyset('-1', fetchPage, row => row.id, row => row.id, 5)

      expect(fetchPage).toHaveBeenCalledTimes(2)
      expect(result).toHaveLength(5)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no new rows/))
    } finally {
      warn.mockRestore()
    }
  })
})
