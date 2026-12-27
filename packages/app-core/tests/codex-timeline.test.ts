import type { CodexTimelineRecord, CodexTimelineTurn } from '@dsh-remote/protocol'
import { describe, expect, it } from 'vitest'
import { CodexChat } from '../src/state/codex-timeline'
import type { ChatItem, ChatMessage } from '../src/types'

// One chat in memory. How it works together with the Host is in codex-host-chat.test.ts.
const SESSION = 'codex:t1'
const record = (type: string, data: Record<string, unknown>): CodexTimelineRecord => ({ type: 'event', event: { type, time: 1, data } })

/** A turn as the Host sends it: `You: words` or `You#prompt-1: words` for prompts, `$ command` for commands, anything else is an answer. */
function turn(index: number, lines: string[], end?: 'completed' | 'interrupted'): CodexTimelineTurn {
  const turnId = `turn-${index}`
  return { turnId, index, from: 0, records: [
    record('turn/start', { turn: turnId, nativeTurnId: turnId }),
    ...lines.map((line, at): CodexTimelineRecord => {
      const id = `${turnId}:item-${at}`
      const [, rpcId, words] = /^You(?:#(\S+))?: (.*)$/u.exec(line) ?? []
      if (words !== undefined) return record('user/message', {
        id, role: 'user', content: [{ type: 'text', text: words }], source: { kind: 'user', ...(rpcId === undefined ? {} : { rpcId }) },
        codexTurnId: turnId, codexTurnOpener: at === 0,
      })
      return line.startsWith('$ ') ? record('tool/call', { turn: turnId, callId: id, name: 'codex.command', arguments: line.slice(2) })
        : record('assistant/message', { turn: turnId, codexTurnId: turnId, message: { id, role: 'assistant', content: [{ type: 'text', text: line }], source: { kind: 'model' } } })
    }),
    ...(end === undefined ? [] : [record('turn/end', { turn: turnId, nativeTurnId: turnId, reason: { kind: end } })]),
  ] }
}

let revision = 0
/** The Host sends all of the loaded part again. */
const snapshot = (chat: CodexChat, turns: CodexTimelineTurn[], { epoch = 'one', hasMore = false } = {}) => chat.receive({
  epoch, revision: revision += 1, hasMore,
  activeTurnId: turns.find(({ records }) => records.at(-1)!.event.type !== 'turn/end')?.turnId ?? null,
  changes: turns.map(({ turnId, index, from, records }) => ({ turnId, index, length: from + records.length, at: from, records })),
}, undefined)

const prompt = (id: string, text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
  kind: 'message', id: `local:${id}`, sessionId: SESSION, role: 'user', text, createdAt: 1, requestRpcId: id, codexTurnOpener: true, ...more,
})
const texts = (rows: ChatItem[]) => rows.map(row => row.kind === 'message' ? `${row.text}${row.sendState ? ` (${row.sendState})` : ''}` : row.kind === 'tool' ? `$ ${row.arguments}` : row.kind)

/** An open chat of which nothing was shown before. */
function openChat(turns: CodexTimelineTurn[], options?: Parameters<typeof snapshot>[2]) {
  const chat = new CodexChat(SESSION)
  chat.open()
  snapshot(chat, turns, options)
  return { chat, rows: chat.rows([]) }
}

describe('rows of an ordered CodeX chat', () => {
  it('a prompt on its way is replaced by the row of the PC, and keeps the files and pictures that were picked here', () => {
    const { chat, rows } = openChat([turn(0, ['You: One', 'First'], 'completed')])
    const files = [{ path: '/project/a.txt', name: 'a.txt', source: 'upload' as const }]
    const sending = prompt('prompt-2', 'Two', { files, images: [{ uri: 'file:///picked.png' }], promptImages: [{ uri: 'file:///picked.png' } as never] })
    const waiting = chat.rows([...rows, sending])
    expect(texts(waiting)).toEqual(['One', 'First', 'Two'])
    const second = turn(1, ['You#prompt-2: Two', 'Second'], 'completed')
    ;(second.records[1]!.event.data.content as unknown[]).push({ type: 'image', attachment: { attachmentId: 'codex-image:1', bytes: 100, mediaType: 'image/png' } })
    snapshot(chat, [turn(0, ['You: One', 'First'], 'completed'), second])
    const arrived = chat.rows(waiting)
    expect(texts(arrived)).toEqual(['One', 'First', 'Two', 'Second'])
    expect(arrived[2]).toMatchObject({ id: 'turn-1:item-0', files, images: [{ attachmentId: 'codex-image:1', uri: 'file:///picked.png' }] })
    // Rows that have not changed stay the same objects, so nothing is drawn again.
    expect(arrived.slice(0, 2)).toEqual(waiting.slice(0, 2))
    expect(arrived[0]).toBe(waiting[0])
    expect(chat.rows(arrived)).toBe(arrived)
    // Also after a restart of the PC program, when its messages have other ids.
    chat.open()
    const again = structuredClone(second)
    again.records[1]!.event.data.id = 'turn-1:item-9'
    snapshot(chat, [turn(0, ['You: One', 'First'], 'completed'), again], { epoch: 'two' })
    expect(chat.rows(arrived)[2]).toMatchObject({ id: 'turn-1:item-9', files, images: [{ uri: 'file:///picked.png' }] })
  })

  it('a prompt that failed or got no answer keeps its place, and is not taken for the same words of another device', () => {
    const turns = [turn(0, ['You: One', 'First'], 'completed')]
    const { chat, rows } = openChat(turns)
    const shown = chat.rows([...rows, prompt('prompt-a', 'Go on', { sendState: 'failed' }), prompt('prompt-b', 'Go on', { sendState: 'unconfirmed' })])
    turns.push(turn(1, ['You: Go on', 'Second'], 'completed'))
    snapshot(chat, turns)
    const later = chat.rows(shown)
    expect(texts(later)).toEqual(['One', 'First', 'Go on (failed)', 'Go on (unconfirmed)', 'Go on', 'Second'])
    // It has arrived after all.
    turns.push(turn(2, ['You#prompt-b: Go on', 'Third'], 'completed'))
    snapshot(chat, turns)
    expect(chat.promptIds()).toEqual(new Set(['prompt-b']))
    const arrived = chat.rows(later)
    expect(texts(arrived)).toEqual(['One', 'First', 'Go on (failed)', 'Go on', 'Second', 'Go on', 'Third'])
    // The turn before it is taken back.
    chat.open()
    snapshot(chat, [turn(0, ['You: Another'], 'completed')], { epoch: 'two' })
    expect(texts(chat.rows(arrived))).toEqual(['Another', 'Go on (failed)'])
  })

  it('without numbers, after a restart of the PC program, only a prompt that has arrived is matched, by its turn or its words', () => {
    const { chat, rows } = openChat([turn(0, ['You: One', 'First'], 'completed')])
    const unknown = prompt('prompt-1', 'Go on', { sendState: 'unconfirmed' })
    const named = prompt('prompt-2', 'Go on', { codexTurnId: 'turn-1' })
    const accepted = prompt('prompt-3', 'Go on', { queuedAdopted: true, codexTurnOpener: false })
    const shown = chat.rows([...rows, unknown, named, accepted])
    snapshot(chat, [turn(0, ['You: One', 'First'], 'completed'), turn(1, ['You: Go on', 'Yes', 'You: Go on'], 'completed')])
    expect(texts(chat.rows(shown))).toEqual(['One', 'First', 'Go on (unconfirmed)', 'Go on', 'Yes', 'Go on'])
  })

  it('a prompt that fails stays where it was sent, and one that was taken back disappears', () => {
    const { chat, rows } = openChat([turn(0, ['You: One'])])
    const sending = chat.rows([...rows, prompt('prompt-1', 'Two', { codexTurnOpener: false })])
    snapshot(chat, [turn(0, ['You: One', 'First'])])
    const later = chat.rows(sending)
    expect(texts(later)).toEqual(['One', 'First', 'Two'])
    const failed = later.map(row => row.id === 'local:prompt-1' ? { ...row, sendState: 'failed' as const } as ChatItem : row)
    snapshot(chat, [turn(0, ['You: One', 'First', 'Second'])])
    expect(texts(chat.rows([...failed, prompt('prompt-2', 'Three', { queuedAdopted: true })]))).toEqual(['One', 'First', 'Two (failed)', 'Second', 'Three'])
    // The PC had said that it has this prompt, but nothing runs that could still take it up.
    snapshot(chat, [turn(0, ['You: One', 'First', 'Second'], 'completed')])
    expect(texts(chat.rows([...failed, prompt('prompt-2', 'Three', { queuedAdopted: true })]))).toEqual(['One', 'First', 'Two (failed)', 'Second'])
  })

  it('kept rows are placeholders: the PC decides, and only prompts without an answer stay', () => {
    const chat = new CodexChat(SESSION)
    const kept: ChatItem[] = [
      { kind: 'message', id: 'turn-0:item-0', sessionId: SESSION, role: 'user', text: 'Old question', createdAt: 1, codexTurnId: 'turn-0' },
      { kind: 'message', id: 'turn-0:item-1', sessionId: SESSION, role: 'assistant', text: 'Old answer', createdAt: 1, codexTurnId: 'turn-0' },
      prompt('prompt-1', 'Arrived'), prompt('prompt-2', 'Unknown'), prompt('prompt-3', 'Being sent'),
      prompt('prompt-4', 'In a turn that is not loaded', { codexTurnId: 'turn-9' }), prompt('prompt-5', 'Never sent'),
      { kind: 'approval', id: 'approval', approvalId: 'a', sessionId: SESSION, toolName: 'rm', createdAt: 1, outcome: 'allowed-once' },
    ]
    expect(chat.rows(kept)).toBe(kept)
    expect(chat.open()).toEqual({})
    snapshot(chat, [turn(0, ['You#prompt-1: Arrived', 'Yes'], 'completed')])
    const pending = [{ id: 'prompt-2', text: 'Unknown', state: 'unknown' as const }, { id: 'prompt-3', text: 'Being sent', state: 'sending' as const }]
    expect(texts(chat.rows(kept, pending))).toEqual(['Arrived', 'Yes', 'Unknown (unconfirmed)', 'Being sent'])
  })

  it('requests stand after their command, and end with their turn', () => {
    const lines = ['You: Go', '$ rm file', 'I have asked']
    const { chat, rows } = openChat([turn(0, lines)])
    const approval = { kind: 'approval' as const, id: 'approval', approvalId: 'a', sessionId: SESSION, toolName: 'rm', turn: 'turn-0', callId: 'turn-0:item-1', createdAt: 1 }
    const question = { kind: 'question', id: 'question', sessionId: SESSION, questionRpcId: 'q', questions: [], createdAt: 1 } as unknown as ChatItem
    const asked = chat.rows([...rows, approval, question])
    expect(texts(asked)).toEqual(['Go', '$ rm file', 'approval', 'I have asked', 'question'])
    snapshot(chat, [turn(0, lines, 'completed')])
    expect(chat.rows(asked).filter(row => row.kind === 'approval')).toEqual([{ ...approval, outcome: 'unavailable' }])
  })
})

describe('the loaded part of an ordered CodeX chat', () => {
  it('grows by pages, and goes on from its last state after a new connection', () => {
    const { chat } = openChat([turn(2, ['You: Three'], 'completed')], { hasMore: true })
    expect(chat.page()).toEqual({ historyHasMore: true, oldestLoadedSeq: 2_000_000 })
    expect(chat.preview()).toBeUndefined()
    const before = chat.before()
    expect(before).toEqual({ epoch: 'one', turnId: 'turn-2', at: 0 })
    expect(chat.prepend({ epoch: 'other', revision, hasMore: false, turns: [] })).toBe(false)
    expect(chat.prepend({ epoch: 'one', revision, hasMore: false, turns: [turn(0, ['You: One\t and more'], 'completed'), turn(1, ['You: Two'], 'completed')] })).toBe(true)
    expect(texts(chat.rows([]))).toEqual(['One\t and more', 'Two', 'Three'])
    expect(chat.page()).toEqual({ historyHasMore: false, oldestLoadedSeq: 0 })
    expect(chat.preview()).toBe('One and more')
    expect(chat.open()).toEqual({ epoch: 'one', revision, turnId: 'turn-0', at: 0 })
    // The Host answers with what was missed.
    const base = revision
    const { records } = turn(3, ['You: Four'], 'completed')
    const missed = { epoch: 'one', base, revision: revision += 1, activeTurnId: null, changes: [{ turnId: 'turn-3', index: 3, length: 3, at: 0, records }] }
    expect(chat.receive(missed, 'turn-3')).toEqual({ ended: ['turn-3'], over: { id: 'turn-3', status: 'completed' } })
    expect(texts(chat.rows([]))).toEqual(['One\t and more', 'Two', 'Three', 'Four'])
    expect(chat.isAt({ epoch: 'one', revision })).toBe(true)
    expect(chat.isAt({ epoch: 'one', revision: revision + 1 })).toBe(false)
    // An update after a gap, or one that is no update, means that the chat has to be opened from its end again.
    expect(chat.receive({ ...missed, base: base + 5, revision: base + 6 }, undefined)).toBeUndefined()
    expect(chat.loaded).toBe(false)
    expect(chat.open()).toEqual({})
    expect(chat.receive({ nonsense: true }, undefined)).toBeUndefined()
  })
})
