/** A connection has two transfer slots per direction. Pictures use one of them, so a prompt with pictures always finds a free one. */
const MAX_READS = 2
const MAX_LARGE_READS = 1
/** Read pictures stay in memory only: scrolling back or reconnecting does not read them again. */
const MAX_KEPT_CHARS = 32 * 1024 * 1024
/** Up to this size a picture surely fits into one encrypted message and needs no chunked transfer. */
export const SMALL_IMAGE_BYTES = 1024 * 1024

interface ImageRead {
  large: boolean
  readers: number
  started: boolean
  controller: AbortController
  promise: Promise<string>
  start: () => void
}

export interface ImageReadRequest {
  /** Account, Host, session and content. Undefined if the content is not known: every view then reads the picture itself. */
  key: string | undefined
  /** Reads are shared only by views of the same connection. */
  connection: number
  large: boolean
  signal: AbortSignal
  read: (signal: AbortSignal) => Promise<string>
  /** Asks the Host whether this chat may still be read, before a kept picture is shown again. */
  confirm: () => Promise<unknown>
}

/** Reads pictures when a view asks for them: few at a time, each one once, and none that nobody waits for any more. */
export function createImageReads(maxKeptChars = MAX_KEPT_CHARS) {
  const kept = new Map<string, string>()
  const reads = new Set<ImageRead>()
  const shared = new Map<string, ImageRead>()
  let keptChars = 0
  let epoch = 0

  const startNext = () => {
    for (const read of reads) {
      const active = [...reads].filter(candidate => candidate.started)
      if (active.length >= MAX_READS) return
      if (read.started || (read.large && active.filter(candidate => candidate.large).length >= MAX_LARGE_READS)) continue
      read.started = true
      read.start()
    }
  }
  const keep = (key: string, uri: string) => {
    if (uri.length > maxKeptChars / 2) return
    keptChars += uri.length - (kept.get(key)?.length ?? 0)
    kept.delete(key)
    kept.set(key, uri)
    for (const [oldest, value] of kept) {
      if (keptChars <= maxKeptChars) return
      kept.delete(oldest)
      keptChars -= value.length
    }
  }
  const drop = (key: string) => {
    keptChars -= kept.get(key)?.length ?? 0
    kept.delete(key)
  }
  const forget = (id: string, read: ImageRead) => {
    reads.delete(read)
    if (shared.get(id) === read) shared.delete(id)
    startNext()
  }
  const create = (id: string, request: ImageReadRequest): ImageRead => {
    const controller = new AbortController()
    const createdIn = epoch
    let start: () => void = () => undefined
    const turn = new Promise<void>((resolve, reject) => {
      start = resolve
      controller.signal.addEventListener('abort', () => reject(cancelled()), { once: true })
    })
    const read: ImageRead = {
      large: request.large, readers: 0, started: false, controller, start,
      promise: turn.then(() => request.read(controller.signal)).then(uri => {
        if (request.key !== undefined && !controller.signal.aborted && createdIn === epoch) keep(request.key, uri)
        return uri
      }).finally(() => forget(id, read)),
    }
    read.promise.catch(() => undefined)
    reads.add(read)
    shared.set(id, read)
    return read
  }

  return {
    async load(request: ImageReadRequest): Promise<string> {
      if (request.signal.aborted) throw cancelled()
      const { key } = request
      if (key !== undefined && kept.has(key)) {
        await request.confirm().catch(error => {
          drop(key)
          throw error
        })
        if (request.signal.aborted) throw cancelled()
        // Sign-out may have removed it meanwhile.
        const uri = kept.get(key)
        if (uri !== undefined) {
          kept.delete(key)
          kept.set(key, uri)
          return uri
        }
      }
      const id = `${request.connection}:${key ?? Math.random()}`
      const read = shared.get(id) ?? create(id, request)
      read.readers += 1
      startNext()
      return new Promise<string>((resolve, reject) => {
        const leave = () => {
          reject(cancelled())
          read.readers -= 1
          if (read.readers > 0) return
          // A later view starts its own read; a running one keeps its place until it has ended.
          if (shared.get(id) === read) shared.delete(id)
          if (!read.started) reads.delete(read)
          read.controller.abort()
        }
        request.signal.addEventListener('abort', leave, { once: true })
        read.promise.then(resolve, reject).finally(() => request.signal.removeEventListener('abort', leave))
      })
    },
    /** Sign-out and reset: also drops what a running read would still add. */
    clear() {
      epoch += 1
      kept.clear()
      keptChars = 0
    },
  }
}

export const codexImageReads = createImageReads()

function cancelled(): Error {
  return Object.assign(new Error('Image loading cancelled'), { code: 'RPC_ABORTED' })
}
