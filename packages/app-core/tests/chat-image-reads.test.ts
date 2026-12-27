import { describe, expect, it, vi } from 'vitest'
import { createImageReads } from '../src/services/chat-image-reads'

/** Reads that end only when the test says so. */
function scenario(maxKeptChars?: number) {
  const reads = createImageReads(maxKeptChars)
  const running = new Map<string, { resolve: (uri: string) => void; reject: (error: Error) => void; signal: AbortSignal }>()
  const started: string[] = []
  const load = (name: string, { large = false, connection = 1, controller = new AbortController(), key = name as string | undefined } = {}) => ({
    controller,
    result: reads.load({
      key, connection, large, signal: controller.signal,
      read: signal => new Promise((resolve, reject) => {
        started.push(name)
        running.set(name, { resolve, reject, signal })
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
    }),
  })
  const finish = async (name: string, uri = `data:${name}`) => {
    running.get(name)!.resolve(uri)
    await vi.waitFor(() => undefined)
  }
  return { reads, load, started, running, finish }
}

describe('reading chat pictures on demand', () => {
  it('reads two at a time and only one of them in chunks', async () => {
    const { load, started, finish } = scenario()
    const results = ['a', 'b', 'c'].map(name => load(name, { large: true }).result)
    results.push(load('small').result)
    await vi.waitFor(() => expect(started).toEqual(['a', 'small']))
    await finish('small')
    expect(started).toEqual(['a', 'small'])
    await finish('a')
    await vi.waitFor(() => expect(started).toEqual(['a', 'small', 'b']))
    await finish('b')
    await vi.waitFor(() => expect(started.at(-1)).toBe('c'))
    await finish('c')
    expect(await Promise.all(results)).toEqual(['data:a', 'data:b', 'data:c', 'data:small'])
  })

  it('shares one read between views and keeps the picture for the next view or connection', async () => {
    const { reads, load, started, finish } = scenario()
    const first = load('a')
    const second = load('a')
    await vi.waitFor(() => expect(started).toEqual(['a']))
    first.controller.abort()
    await expect(first.result).rejects.toMatchObject({ code: 'RPC_ABORTED' })
    await finish('a')
    expect(await second.result).toBe('data:a')
    expect(await load('a', { connection: 2 }).result).toBe('data:a')
    expect(started).toEqual(['a'])
    reads.clear()
    const again = load('a')
    await vi.waitFor(() => expect(started).toEqual(['a', 'a']))
    // Sign-out while a picture is read: the result is not kept either.
    reads.clear()
    await finish('a')
    expect(await again.result).toBe('data:a')
    load('a').result.catch(() => undefined)
    await vi.waitFor(() => expect(started).toEqual(['a', 'a', 'a']))
  })

  it('drops waiting reads nobody needs, and a cancelled or failed one never blocks the next', async () => {
    const { load, started, running, finish } = scenario()
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(name => load(name))
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']))
    c!.controller.abort()
    await expect(c!.result).rejects.toMatchObject({ code: 'RPC_ABORTED' })
    a!.controller.abort()
    await expect(a!.result).rejects.toMatchObject({ code: 'RPC_ABORTED' })
    expect(running.get('a')!.signal.aborted).toBe(true)
    await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'd']))
    running.get('b')!.reject(new Error('lost'))
    await expect(b!.result).rejects.toThrow('lost')
    const retry = load('a')
    await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'd', 'a']))
    await finish('a')
    await finish('d')
    expect(await Promise.all([retry.result, d!.result])).toEqual(['data:a', 'data:d'])
    const late = new AbortController()
    late.abort()
    await expect(load('a', { controller: late }).result).rejects.toMatchObject({ code: 'RPC_ABORTED' })
  })

  it('keeps a bounded amount in memory and nothing without a key', async () => {
    const { load, started, finish } = scenario(20)
    for (const name of ['a', 'b', 'c']) {
      const { result } = load(name)
      await vi.waitFor(() => expect(started.at(-1)).toBe(name))
      await finish(name, name.repeat(8))
      expect(await result).toBe(name.repeat(8))
    }
    expect(await load('c').result).toBe('cccccccc')
    expect(started).toEqual(['a', 'b', 'c'])
    void load('a').result.catch(() => undefined)
    void load('private', { key: undefined }).result.catch(() => undefined)
    void load('private', { key: undefined }).result.catch(() => undefined)
    await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'c', 'a', 'private']))
  })
})
