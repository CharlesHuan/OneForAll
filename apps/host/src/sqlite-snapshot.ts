import { open, stat } from 'node:fs/promises'
import type { SqlJsStatic } from 'sql.js'

const MAX_BYTES = 32 * 1024 * 1024
let engine: Promise<SqlJsStatic> | undefined
function loadEngine(): Promise<SqlJsStatic> {
  // The inline distribution contains its own WASM bytes. No filesystem lookup or network request.
  return engine ??= import('sql.js/dist/sql-wasm-inline.js').then(module => module.default())
}

export async function selfTestPortableSqlite(): Promise<void> {
  const { Database } = await loadEngine()
  const db = new Database()
  try {
    if (db.exec('SELECT 1')[0]?.values[0]?.[0] !== 1) throw new Error('SQLite self-test failed')
  } finally {
    db.close()
  }
}

async function readBounded(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size > maxBytes) throw new Error('Unsupported SQLite snapshot size')
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('Truncated SQLite snapshot')
      offset += bytesRead
    }
    const after = await handle.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('SQLite snapshot changed')
    return bytes
  } finally {
    await handle.close()
  }
}

// sql.js accepts a single database image. Apply only valid frames through the last commit
// to a private copy, so the host never checkpoints or locks the running database.
function withCommittedPages(main: Buffer, wal: Buffer): Buffer {
  if (wal.length < 32) return main
  const magic = wal.readUInt32BE(0)
  const pageSize = wal.readUInt32BE(8)
  const sizeTag = main.readUInt16BE(16)
  if ((magic !== 0x377f0682 && magic !== 0x377f0683) || wal.readUInt32BE(4) !== 3007000
    || pageSize !== (sizeTag === 1 ? 65536 : sizeTag) || pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) {
    throw new Error('Invalid SQLite WAL header')
  }
  const word = magic === 0x377f0682 ? wal.readUInt32LE.bind(wal) : wal.readUInt32BE.bind(wal)
  let a = 0, b = 0
  function checksum(start: number, end: number) {
    for (let cursor = start; cursor < end; cursor += 8) {
      a = (a + word(cursor) + b) >>> 0
      b = (b + word(cursor + 4) + a) >>> 0
    }
  }
  const matches = (index: number) => a === wal.readUInt32BE(index) && b === wal.readUInt32BE(index + 4)
  checksum(0, 24)
  if (!matches(24)) throw new Error('Invalid SQLite WAL checksum')
  const stride = pageSize + 24
  let committed = 0, pages = 0
  for (let i = 32; i + stride <= wal.length; i += stride) {
    if (wal.readUInt32BE(i) === 0 || wal.readUInt32BE(i + 8) !== wal.readUInt32BE(16)
      || wal.readUInt32BE(i + 12) !== wal.readUInt32BE(20)) break
    checksum(i, i + 8)
    checksum(i + 24, i + stride)
    if (!matches(i + 16)) break
    const count = wal.readUInt32BE(i + 4)
    if (count > 0) { committed = i; pages = count }
  }
  if (!committed) return main
  if (pages * pageSize > MAX_BYTES) throw new Error('SQLite WAL snapshot too large')
  const image = Buffer.alloc(pages * pageSize)
  main.copy(image)
  for (let i = 32; i <= committed; i += stride) {
    const page = wal.readUInt32BE(i)
    if (page <= pages) wal.copy(image, (page - 1) * pageSize, i + 24, i + stride)
  }
  return image
}

async function readSnapshot(path: string): Promise<Buffer> {
  const start = await stat(path)
  const main = await readBounded(path, MAX_BYTES)
  if (main.length < 100 || main.toString('latin1', 0, 16) !== 'SQLite format 3\0') throw new Error('Invalid SQLite snapshot')
  if (main[18] !== 2) return main
  let wal: Buffer | undefined
  try {
    wal = await readBounded(path + '-wal', MAX_BYTES - main.length)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // A checkpoint between the two reads can merge or recycle pages in the main file.
  const end = await stat(path)
  if (start.ino !== end.ino || start.size !== end.size || start.mtimeMs !== end.mtimeMs) throw new Error('SQLite checkpoint in progress')
  return wal ? withCommittedPages(main, wal) : main
}

export async function readSnapshotRows<T>(
  path: string,
  query: string,
  collect: (rows: Iterable<Record<string, unknown>>) => T,
): Promise<T> {
  const image = await readSnapshot(path)
  const { Database } = await loadEngine()
  const db = new Database(image)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA hard_heap_limit=67108864;')
    const statement = db.prepare(query)
    try {
      function* rows() { while (statement.step()) yield statement.getAsObject() }
      return collect(rows())
    } finally {
      statement.free()
    }
  } finally {
    db.close()
  }
}
