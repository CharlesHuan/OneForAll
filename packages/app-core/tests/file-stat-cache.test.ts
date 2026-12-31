import { describe, expect, it, vi } from 'vitest'
import { FileStatCache } from '../src/services/file-stat-cache'

describe('FileStatCache', () => {
  it('deduplicates concurrent lookups and caches successful stat bytes', async () => {
    const cache = new FileStatCache()
    const fetcher = vi.fn(async (_sid: string, path: string) => ({
      absolutePath: `/ws/${path}`,
      version: 'v1',
      bytes: 1_500_000,
    }))

    const [a, b] = await Promise.all([
      cache.lookup(1, 's1', 'report.pdf', fetcher),
      cache.lookup(1, 's1', 'report.pdf', fetcher),
    ])

    const known = { status: 'ok', bytes: 1_500_000, absolutePath: '/ws/report.pdf' }
    expect(a).toEqual(known)
    expect(b).toEqual(known)
    expect(fetcher).toHaveBeenCalledTimes(1)

    const cached = await cache.lookup(1, 's1', 'report.pdf', fetcher)
    expect(cached).toEqual(known)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('caches missing/failed lookups so deleted files do not spam stat RPCs', async () => {
    const cache = new FileStatCache()
    const fetcher = vi.fn(async () => {
      throw new Error('ENOENT')
    })

    expect(await cache.lookup(1, 's1', 'gone.pdf', fetcher)).toEqual({ status: 'missing' })
    expect(await cache.lookup(1, 's1', 'gone.pdf', fetcher)).toEqual({ status: 'missing' })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('keeps the reason of a refusal until a turn may have changed the file', async () => {
    const cache = new FileStatCache()
    let written = false
    const fetcher = vi.fn(async (_sid: string, path: string) => {
      if (!written) throw Object.assign(new Error('gone'), { code: 'CODEX_WORKSPACE_PATH_DENIED', details: { reason: 'not-found' } })
      return { absolutePath: `/ws/${path}`, version: 'v1', bytes: 9 }
    })

    expect(await cache.lookup(1, 's1', 'new.xlsx', fetcher)).toEqual({ status: 'missing', reason: 'not-found' })
    written = true
    expect(await cache.lookup(1, 's1', 'new.xlsx', fetcher)).toEqual({ status: 'missing', reason: 'not-found' })
    cache.forget()
    expect(await cache.lookup(1, 's1', 'new.xlsx', fetcher)).toMatchObject({ status: 'ok', bytes: 9 })
    expect(await cache.lookup(1, 's1', 'new.xlsx', fetcher)).toMatchObject({ status: 'ok', bytes: 9 })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('does not keep an answer from before the change that is still on its way', async () => {
    const cache = new FileStatCache()
    const answers: Array<(bytes: number) => void> = []
    const fetcher = vi.fn((_sid: string, path: string) => new Promise<{ absolutePath: string; version: string; bytes: number }>(resolve => {
      answers.push(bytes => resolve({ absolutePath: `/ws/${path}`, version: 'v', bytes }))
    }))
    const before = cache.lookup(1, 's1', 'a.xlsx', fetcher)
    await Promise.resolve()
    cache.forget()
    const after = cache.lookup(1, 's1', 'a.xlsx', fetcher)
    await Promise.resolve()
    expect(fetcher).toHaveBeenCalledTimes(2)
    answers[1]!(2)
    expect(await after).toMatchObject({ bytes: 2 })
    answers[0]!(1)
    expect(await before).toMatchObject({ bytes: 1 })
    expect(cache.get(1, 's1', 'a.xlsx')).toMatchObject({ bytes: 2 })
  })

  it('takes a lost connection or a slow line for no answer', async () => {
    const cache = new FileStatCache()
    const fetcher = vi.fn<Parameters<typeof cache.lookup>[3]>()
      .mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' }))
      .mockRejectedValueOnce(new Error('RPC_TIMEOUT'))
      .mockResolvedValueOnce({ absolutePath: '/ws/a.xlsx', version: 'v1', bytes: 9 } as never)
    expect(await cache.lookup(1, 's1', 'a.xlsx', fetcher)).toEqual({ status: 'missing' })
    expect(await cache.lookup(1, 's1', 'a.xlsx', fetcher)).toEqual({ status: 'missing' })
    expect(await cache.lookup(1, 's1', 'a.xlsx', fetcher)).toMatchObject({ status: 'ok', bytes: 9 })
  })

  it('never sends a waiting request that nobody wants any more', async () => {
    const cache = new FileStatCache()
    const answers: Array<() => void> = []
    const fetcher = vi.fn((_sid: string, path: string) => new Promise<{ absolutePath: string; version: string; bytes: number }>(resolve => {
      answers.push(() => resolve({ absolutePath: `/ws/${path}`, version: 'v', bytes: 1 }))
    }))
    const asked = () => fetcher.mock.calls.map(([, path]) => path)
    // Two replies name `shared.xlsx`. One of them, with ten more files, leaves the screen at once.
    const gone = new AbortController()
    const names = Array.from({ length: 10 }, (_, index) => `${index}.xlsx`)
    const left = [...names, 'shared.xlsx'].map(name => cache.lookup(1, 's1', name, fetcher, gone.signal))
    const shared = cache.lookup(1, 's1', 'shared.xlsx', fetcher, new AbortController().signal)
    await Promise.resolve()
    gone.abort()
    expect(asked()).toEqual(['0.xlsx', '1.xlsx', '2.xlsx'])
    for (let index = 0; index < 4; index += 1) {
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(index))
      answers[index]!()
    }
    expect(await shared).toMatchObject({ status: 'ok' })
    await Promise.all(left)
    expect(asked()).toEqual(['0.xlsx', '1.xlsx', '2.xlsx', 'shared.xlsx'])
    // Somebody who comes back is not told that the file is missing.
    const back = cache.lookup(1, 's1', '7.xlsx', fetcher, new AbortController().signal)
    await vi.waitFor(() => expect(answers.length).toBe(5))
    answers[4]!()
    expect(await back).toMatchObject({ status: 'ok' })
  })

  it('bounds concurrent stat calls to 3 and resolves queued entries cleanly on clear()', async () => {
    const cache = new FileStatCache()
    let active = 0
    let peak = 0
    const resolvers: Array<() => void> = []

    const fetcher = vi.fn(async (_sid: string, path: string) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise<void>(resolve => resolvers.push(resolve))
      active -= 1
      return { absolutePath: `/ws/${path}`, version: 'v1', bytes: 42 }
    })

    const p1 = cache.lookup(1, 's1', 'f1.pdf', fetcher)
    const p2 = cache.lookup(1, 's1', 'f2.pdf', fetcher)
    const p3 = cache.lookup(1, 's1', 'f3.pdf', fetcher)
    const p4 = cache.lookup(1, 's1', 'f4.pdf', fetcher)
    const p5 = cache.lookup(1, 's1', 'f5.pdf', fetcher)
    await Promise.resolve()

    expect(peak).toBe(3)
    expect(fetcher).toHaveBeenCalledTimes(3)

    cache.clear()
    resolvers.forEach(fn => fn())

    expect(await p4).toEqual({ status: 'missing' })
    expect(await p5).toEqual({ status: 'missing' })
    expect(await p1).toEqual({ status: 'ok', bytes: 42, absolutePath: '/ws/f1.pdf' })
    await Promise.all([p2, p3])
    expect(cache.get(1, 's1', 'f1.pdf')).toBeUndefined()
  })

  it('does not delete a newer generation inflight entry when a stale pre-clear lookup finishes', async () => {
    const cache = new FileStatCache()
    let resolveStale!: () => void
    let resolveFresh!: () => void
    let callCount = 0

    const fetcher = vi.fn(async (_sid: string, _path: string) => {
      callCount += 1
      if (callCount === 1) {
        await new Promise<void>(resolve => { resolveStale = resolve })
        return { absolutePath: '/ws/a.pdf', version: 'v1', bytes: 111 }
      }
      await new Promise<void>(resolve => { resolveFresh = resolve })
      return { absolutePath: '/ws/a.pdf', version: 'v2', bytes: 222 }
    })

    const stalePromise = cache.lookup(1, 's1', 'a.pdf', fetcher)
    await Promise.resolve()
    cache.clear()

    const freshA = cache.lookup(1, 's1', 'a.pdf', fetcher)
    await Promise.resolve()
    resolveStale()
    await stalePromise

    const freshB = cache.lookup(1, 's1', 'a.pdf', fetcher)
    expect(fetcher).toHaveBeenCalledTimes(2)

    resolveFresh()
    expect(await Promise.all([freshA, freshB])).toEqual([
      { status: 'ok', bytes: 222, absolutePath: '/ws/a.pdf' },
      { status: 'ok', bytes: 222, absolutePath: '/ws/a.pdf' },
    ])
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})
