import { expect, it } from 'vitest'
import { canSubmitPending, changePending, nextPrompt, restorePending } from '../src/lib/pending-prompts'
import { promptFeatures } from '../src/lib/prompt-features'
import { availableHandoffTargets } from '../src/lib/handoff-workspace'

it('reorders, edits, holds and withdraws staged prompts without allowing an ambiguous retry', () => {
  const one = { id: 'test-entry-1', text: 'one', state: 'saved' }
  const two = { id: 'test-entry-2', text: 'two', state: 'next' }
  const three = { id: 'test-entry-3', text: 'three', state: 'next' }
  let rows = restorePending([one, two, three, three, { id: 'bad' }])
  expect(rows).toHaveLength(3)
  expect(canSubmitPending(rows, rows[2]!, three.text)).toBe(false)
  expect(canSubmitPending(rows, rows[1]!, two.text)).toBe(true)
  expect(canSubmitPending(rows, rows[1]!, 'stale text')).toBe(false)
  expect(nextPrompt(rows)?.id).toBe(two.id)
  rows = changePending(rows, three.id, 'up')
  rows = changePending(rows, two.id, { text: ' revised ' })
  expect(nextPrompt(rows)?.id).toBe(three.id)
  rows = changePending(rows, three.id, 'saved')
  expect(nextPrompt(rows)).toEqual({ ...two, text: 'revised' })
  rows = changePending(rows, one.id, 'next')
  expect(nextPrompt(rows)).toEqual({ ...one, state: 'next' })
  rows = restorePending([{ ...one, state: 'sending' }, ...rows.slice(1)])
  expect(rows[0]?.state).toBe('unknown')
  expect(changePending(rows, one.id, 'next')).toBe(rows)
  expect(changePending(rows, one.id, { text: 'replay' })).toBe(rows)
  expect(nextPrompt(rows)).toBeUndefined()
  expect(canSubmitPending(rows, rows[2]!, rows[2]!.text)).toBe(false)
  rows = changePending(rows, one.id, 'remove')
  expect(nextPrompt(rows)?.text).toBe('revised')
})

it('honors read-only handoff, explicit steering and per-backend access policies', () => {
  const host = { capabilities: () => ['ofa.prompt.receipts.v1', 'ofa.harness.read-only.v1', 'ofa.codex.steer.v1', 'ofa.acp.auto-approve.v1'] }
  expect(promptFeatures(host, 'codex')).toMatchObject({ writable: true, fullAccess: false, steer: true, receipts: true })
  expect(promptFeatures(host, 'kimi')).toMatchObject({ writable: true, fullAccess: true, steer: false, receipts: true })
  expect(promptFeatures({}, 'codex')).toMatchObject({ fullAccess: false, receipts: false })
  expect(promptFeatures(host, 'harness')).toMatchObject({ writable: false, steer: false, receipts: false })
  const targets = availableHandoffTargets({
    harnessWritable: promptFeatures(host, 'harness').writable,
    codexAvailable: true, kimiAvailable: true, piAvailable: false, claudeAvailable: false,
    opencodeAvailable: false, cursorAvailable: false, hermesAvailable: false, antigravityAvailable: false,
    customAcpBackends: ['harness'],
  }, 'kimi')
  expect(targets).toEqual(['codex', 'kimi'])
})
