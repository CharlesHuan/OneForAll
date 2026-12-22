import { statfs } from 'node:fs/promises'
import { RpcError } from './safe-error.js'

export const HOST_UPLOAD_ACTIVE_LIMIT = 4
export const UPLOAD_DISK_FREE_BYTES = 32 * 1024 * 1024

type Entry = { dev: number; remaining: number }

// Both LAN and normal RPC transfers enter the same Host budget. An invalid
// operator-supplied ceiling must not silently enable unrestricted uploads.
function fileLimit(value = process.env.EVA_WORKSPACE_UPLOAD_MAX_BYTES): number {
  if (value === undefined || value.trim() === '') return Number.MAX_SAFE_INTEGER
  const bytes = Number(value)
  return /^[1-9][0-9]*$/.test(value.trim()) && Number.isSafeInteger(bytes) ? bytes : 0
}

export class WorkspaceUploadBudget {
  get count() { return this.active.size }
  private readonly active = new Set<Entry>()
  private queue: Promise<unknown> = Promise.resolve()
  private readonly fileBytes = fileLimit()

  constructor(
    private readonly limits = {
      active: HOST_UPLOAD_ACTIVE_LIMIT,
      diskFreeBytes: UPLOAD_DISK_FREE_BYTES,
    },
    private readonly freeBytes: (root: string) => Promise<number> = async root => {
      const disk = await statfs(root)
      return disk.bavail * disk.bsize
    },
  ) {}

  // Disk free space already accounts for bytes written. Only reserve the
  // remaining chunks on this volume, including transfers from other peers.
  private async checkSpace(root: string, dev: number, additional: number) {
    const free = await this.freeBytes(root)
    let available = free - this.limits.diskFreeBytes
    for (const entry of this.active) if (entry.dev === dev) available -= entry.remaining
    if (!Number.isFinite(free) || additional > available)
      throw new RpcError('UPLOAD_LIMIT', 'There is not enough free space in the workspace.')
  }

  reserve(root: string, dev: number, bytes: number) {
    // Serialize disk checks and reservations across all peer upload hosts.
    const next = this.queue.then(async () => {
      if (!this.fileBytes || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.fileBytes)
        throw new RpcError('UPLOAD_LIMIT', 'File exceeds the workspace upload limit configured on this Host.')
      if (this.active.size >= this.limits.active) throw new RpcError('UPLOAD_LIMIT', 'Too many simultaneous uploads.')
      await this.checkSpace(root, dev, bytes)
      const entry: Entry = { dev, remaining: bytes }
      this.active.add(entry)
      let done = false
      return {
        checkDisk: () => this.checkSpace(root, dev, 0),
        consume: (amount: number) => { entry.remaining -= amount },
        commit: () => {
          if (done) return
          done = true
          this.active.delete(entry)
        },
        release: () => {
          if (done) return
          done = true
          this.active.delete(entry)
        },
      }
    })
    this.queue = next.catch(() => undefined)
    return next
  }
}

export type UploadReservation = Awaited<ReturnType<WorkspaceUploadBudget['reserve']>>
