import type { CodexThreadWriterStatus } from '@dsh-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { loadCodexWriterStatus } from '../src/services/codex-writer-status'

const status = (): CodexThreadWriterStatus => ({
  threadId: 'thread-1', observedAt: 1_800_000_000_000,
  threadStatus: 'idle', remoteOwner: 'none', hostPendingApproval: false, hostGoal: 'inactive',
  nativeWriter: { state: 'not_detected', processes: [] },
})

describe('Codex conversation ownership read', () => {
  it('preserves Host and computer-process observations without inferring that idle means released', async () => {
    await runScenarios([
      { name: 'Host idle while a desktop client holds a writer', patch: {
        nativeWriter: { state: 'detected', processes: [{ pid: 42, name: 'codex.exe', parentName: 'ChatGPT.exe', belongsToHost: false }] },
      } },
      { name: 'another Remote client with no native process detected', patch: { threadStatus: 'active', remoteOwner: 'other_device' } },
      { name: 'unsupported computer process check keeps Host observations', patch: { nativeWriter: { state: 'unsupported', processes: [] } } },
      { name: 'failed computer check remains unavailable', patch: { nativeWriter: { state: 'unavailable', processes: [] } } },
    ].map(row => ({ name: row.name, run: async () => {
      const response = { ...status(), ...row.patch }
      const request = vi.fn().mockResolvedValue(response)
      const signal = new AbortController().signal
      await expect(loadCodexWriterStatus({ request }, 'thread-1', signal, true)).resolves.toEqual(response)
      expect(request).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledWith('dsh/threadWriterStatus', { threadId: 'thread-1' }, signal)
    } })))
  })

  it('rejects unsupported, cancelled, invalid and cross-thread reads without replaying requests', async () => {
    await runScenarios([
      { name: 'legacy Host', supported: false, calls: 0 },
      { name: 'cancelled before read', abortBefore: true, calls: 0 },
      { name: 'invalid thread id', threadId: '', calls: 0 },
      { name: 'response for another thread', response: { ...status(), threadId: 'thread-2' }, calls: 1 },
      { name: 'invalid response', response: { ...status(), nativeWriter: { state: 'detected', processes: [] } }, calls: 1 },
      { name: 'unexpected private process detail', response: {
        ...status(), nativeWriter: { state: 'detected', processes: [{ pid: 42, name: 'codex.exe', parentName: null, belongsToHost: false, commandLine: 'private' }] },
      }, calls: 1 },
      { name: 'cancelled during request', abortDuring: true, calls: 1 },
      { name: 'Host request failure', failure: true, calls: 1 },
    ].map(row => ({ name: row.name, run: async () => {
      const controller = new AbortController()
      if (row.abortBefore) controller.abort()
      const request = vi.fn().mockImplementation(async () => {
        if (row.abortDuring) controller.abort()
        if (row.failure) throw new Error('synthetic host error')
        return row.response ?? status()
      })
      await expect(loadCodexWriterStatus({ request }, row.threadId ?? 'thread-1', controller.signal, row.supported ?? true)).rejects.toThrow()
      expect(request).toHaveBeenCalledTimes(row.calls)
    } })))
  })
})
