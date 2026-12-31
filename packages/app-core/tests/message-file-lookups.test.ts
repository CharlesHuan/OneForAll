import { mkdtempSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand/vanilla'
import { app, SESSION, settle, startApp, useTestPc, type Phone } from './helpers/codex-phone'
import { text } from './helpers/codex-pc.mjs'

// How often a phone asks a computer about the files of its chats: the real part of a message with its lists, on the whole
// app and the real Host with real files. React is replaced by the few hooks that part uses.
const react = vi.hoisted(() => {
  type Slot = { value?: any; deps?: readonly unknown[]; cleanup?: (() => void) | void }
  type Part = { slots: Slot[]; next: number; effects: Array<() => void>; redraw: () => void }
  let part: Part
  const slot = (first: () => Slot) => { const at = part.next++; return part.slots[at] ??= first() }
  const same = (before?: readonly unknown[], now?: readonly unknown[]) => before !== undefined && now !== undefined && now.every((value, index) => Object.is(value, before[index]))
  const hooks = {
    useRef: (value: unknown) => slot(() => ({ value: { current: value } })).value,
    useState(value: unknown) {
      const { redraw } = part
      const own: Slot = slot(() => ({ value: [value, (next: unknown) => {
        const now = typeof next === 'function' ? next(own.value[0]) : next
        if (Object.is(now, own.value[0])) return
        own.value = [now, own.value[1]]
        redraw()
      }] }))
      return own.value
    },
    useMemo(create: () => unknown, deps: readonly unknown[]) {
      const own = slot(() => ({}))
      if (!same(own.deps, deps)) Object.assign(own, { value: create(), deps })
      return own.value
    },
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const own = slot(() => ({}))
      if (same(own.deps, deps)) return
      own.deps = deps
      part.effects.push(() => { own.cleanup?.(); own.cleanup = effect() })
    },
    useSyncExternalStore(subscribe: (changed: () => void) => () => void, get: () => unknown) {
      const { redraw } = part
      const own = slot(() => ({}))
      own.cleanup ??= subscribe(() => { if (!Object.is(get(), own.value)) redraw() })
      return own.value = get()
    },
    createContext(value: unknown) { const context = { value, Provider: {} }; context.Provider = { context }; return context },
    useContext: (context: { value: unknown }) => context.value,
  }
  return {
    hooks,
    /** Draws a part now and after every change, until it is removed. */
    mount<T>(draw: () => T) {
      let shown: T, waiting = false, gone = false
      const render = () => {
        waiting = false
        if (gone) return
        part = own
        own.next = 0
        shown = draw()
        for (const effect of own.effects.splice(0)) effect()
      }
      const own: Part = { slots: [], next: 0, effects: [], redraw() { if (!waiting) { waiting = true; queueMicrotask(render) } } }
      render()
      return { shown: () => shown, remove() { gone = true; for (const { cleanup } of own.slots) cleanup?.() } }
    },
  }
})
vi.mock('react', async original => ({ ...await original<typeof import('react')>(), ...react.hooks }))
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const create = (state: StateCreator<unknown>) => {
    const store = createStore(state)
    return Object.assign((select = (value: unknown) => value) => react.hooks.useSyncExternalStore(store.subscribe, () => select(store.getState())), store)
  }
  return { create: (state?: StateCreator<unknown>) => state ? create(state) : create }
})
vi.mock('expo-file-system', () => ({ File: class {}, FileMode: {}, Paths: {} }))
vi.mock('../src/ui/pixel', async () => (await import('./mock-pixel')).pixelMock)
vi.mock('../src/ui/theme-context', () => ({ useTheme: () => ({ colors: {} }) }))
vi.mock('../src/ui/icons', () => ({ ChevronDown: 'Icon', ChevronRight: 'Icon', Files: 'Icon' }))
vi.mock('../src/ui/file-card', async original => ({ ...await original<object>(), PresentedFileCard: 'PresentedFileCard' }))
vi.mock('../src/ui/chat-image', () => ({}))
vi.mock('../src/ui/code-block', () => ({}))
vi.mock('../src/ui/dsh-icons', () => ({}))
vi.mock('../src/ui/math-formula', () => ({}))
vi.mock('../src/ui/mermaid/mermaid-block', () => ({}))
vi.mock('../src/ui/quote-preview', () => ({}))

const COUNT = 300
const project = mkdtempSync(join(tmpdir(), 'chat-lookups-'))
const file = (kind: string, index: number) => `${kind}/报告 ${index}.xlsx`
/** One file per paragraph, the way an agent lists what it has made. */
const paragraphs = (kind: string, count = COUNT) => Array.from({ length: count }, (_, index) => `\`${file(kind, index)}\``).join('\n\n')

/** Everything the phone has asked about files, in order. */
let asked: string[] = []
const lookups = () => asked.splice(0).map(entry => entry.replace(/^stat /, ''))

useTestPc({ others: ['thread-2'], folders: { 'thread-1': project, 'thread-2': project } })
beforeAll(async () => {
  for (const kind of ['old', 'new']) await mkdir(join(project, kind))
  await Promise.all(Array.from({ length: COUNT }, (_, index) => writeFile(join(project, file('old', index)), 'x'.repeat(index + 1))))
})
afterAll(() => rm(project, { recursive: true, force: true }))
beforeEach(() => {
  asked = []
  app.pc.before = async (_method, params) => {
    const { endpoint, payload } = params as { endpoint?: string; payload?: { args?: { path?: string } } }
    if (endpoint?.startsWith('workspaceFiles/')) asked.push(`${endpoint.slice(15)} ${payload?.args?.path}`)
    return undefined
  }
})

type Node = { type: any; props: Record<string, any> }
/** The files below a message as the list draws them: what someone sees, and can tap. */
async function draw(words: string, sessionId = SESSION) {
  const { extractReferencedFiles, parseMarkdownBlocks } = await import('../src/ui/markdown')
  const { MessageFiles } = await import('../src/screens/chat/message-files')
  const { WorkspaceDownloadProvider } = await import('../src/screens/workspace-download')
  const files = extractReferencedFiles(parseMarkdownBlocks(words, { current: undefined }))
  const provider = react.mount(() => WorkspaceDownloadProvider({ sessionId, children: null }) as unknown as Node).shown()
  provider.type.context.value = provider.props.value
  const part = react.mount(() => (MessageFiles as unknown as { type: (props: object) => Node | null }).type({ sessionId, files }))
  const nodes = (node: any): Node[] => Array.isArray(node) ? node.flatMap(nodes)
    : typeof node?.type === 'function' ? nodes(node.type(node.props)) : node?.type ? [node, ...nodes(node.props.children)] : []
  const all = () => nodes(part.shown())
  return {
    files,
    remove: part.remove,
    cards: () => all().filter(node => node.type === 'PresentedFileCard').map(node => node.props as { file: { path: string; description: string }; note?: string; onSave?: () => void }),
    paths: () => all().filter(node => node.type === 'PresentedFileCard').map(node => node.props.file.path as string),
    rows: () => all().filter(node => node.type === 'Pressable').map(node => node.props.accessibilityLabel as string),
    tap(label: string) { all().find(node => node.type === 'Pressable' && node.props.accessibilityLabel.startsWith(label))!.props.onPress() },
  }
}

/** The disk takes real time, while the clock of the tests stands still. */
async function calm(phone: Phone) {
  for (let quiet = 0, before = -1; quiet < 20;) {
    await settle(phone)
    for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve))
    quiet = asked.length === before ? quiet + 1 : 0
    before = asked.length
  }
}
async function chat(words: string): Promise<Phone> {
  app.pc.codex.turn([text('请生成表格')], words)
  const phone = await startApp()
  await phone.show()
  asked = []
  return phone
}

const range = (from: number, to: number, kind = 'old') => Array.from({ length: to - from }, (_, index) => file(kind, from + index))
/** A whole turn. It takes its time, so the phone sees it running. */
async function turn(phone: Phone) {
  app.pc.codex.begin([text('继续')])
  await settle(phone)
  expect(phone.get().selectedSession?.running).toBe(true)
  app.pc.codex.say('Done')
  app.pc.codex.finish()
  await calm(phone)
  expect(phone.get().selectedSession?.running).toBe(false)
}

describe('a long list of files', () => {
  it('is looked up for the cards only, and further as someone opens it', async () => {
    const words = paragraphs('old')
    const phone = await chat(words)
    const reply = await draw(words)
    await calm(phone)
    expect(lookups()).toEqual(range(0, 6))
    expect(reply.paths()).toEqual(range(0, 6))
    expect(reply.cards()[5]).toMatchObject({ note: undefined, onSave: expect.any(Function), file: { description: expect.stringContaining('6B') } })
    const { relatedFiles, showMore } = (await import('../src/locales/i18n')).strings.sessionActivity
    expect(reply.rows()).toEqual([`${relatedFiles} · 294`])

    reply.tap(relatedFiles)
    await calm(phone)
    expect(lookups()).toEqual(range(6, 26))
    expect(reply.rows()).toEqual([`${relatedFiles} · 294`, `${showMore} · 274`])
    reply.tap(showMore)
    await calm(phone)
    expect(lookups()).toEqual(range(26, 46))
    // The last file of the list is as good as the first.
    while (reply.rows().length > 1) { reply.tap(showMore); await calm(phone) }
    expect(lookups()).toEqual(range(46, 300))
    expect(reply.paths()).toEqual(range(0, 300))
    expect(reply.cards().at(-1)).toMatchObject({ onSave: expect.any(Function), file: { description: expect.stringContaining('300B') } })
    reply.tap(relatedFiles)
    await calm(phone)
    expect(reply.paths()).toEqual(range(0, 6))
    expect(lookups()).toEqual([])
  })

  it('is not looked up again when a turn ends, nor when it is scrolled away and back', async () => {
    const words = paragraphs('old')
    const phone = await chat(words)
    const reply = await draw(words)
    await calm(phone)
    expect(lookups()).toHaveLength(6)
    for (let round = 0; round < 3; round += 1) await turn(phone)
    expect(lookups()).toEqual([])
    // A turn may have changed the files, so the first visit after one asks once. The next one is only being written.
    reply.remove()
    app.pc.codex.begin([text('继续')])
    for (let visit = 0; visit < 3; visit += 1) {
      app.pc.codex.say(`Part ${visit}`)
      const again = await draw(words)
      await calm(phone)
      expect(again.paths()).toEqual(range(0, 6))
      again.remove()
    }
    expect(phone.get().selectedSession?.running).toBe(true)
    expect(lookups()).toEqual(range(0, 6))
  })

  it('costs next to nothing when someone scrolls past it', async () => {
    const phone = await chat(paragraphs('old'))
    // Fifty long replies fly by. Three requests are on their way, the others are never sent.
    for (let index = 0; index < 50; index += 1) (await draw(paragraphs('old').replaceAll('报告', `报告${index}`))).remove()
    const last = await draw(paragraphs('old'))
    await calm(phone)
    expect(last.paths()).toEqual(range(0, 6))
    expect(lookups().sort()).toEqual([...range(0, 6), ...[0, 1, 2].map(index => file('old', index).replace('报告', '报告0'))].sort())
  })

  it('that is still being written appears as soon as its turn has ended', async () => {
    const phone = await chat('Hello')
    const words = paragraphs('new')
    app.pc.codex.begin([text('再来一份')])
    app.pc.codex.say(words)
    await calm(phone)
    const reply = await draw(words)
    await calm(phone)
    // Nothing is there yet. These are mere names, so they may be anything.
    expect(lookups()).toEqual(range(0, 12, 'new'))
    expect(reply.paths()).toEqual([])
    await Promise.all(range(0, COUNT, 'new').map(path => writeFile(join(project, path), 'new')))
    app.pc.codex.finish()
    await calm(phone)
    expect(reply.paths()).toEqual(range(0, 6, 'new'))
    expect(lookups().length).toBeLessThanOrEqual(12)
    // That was its own turn. The next ones do not matter to it.
    await turn(phone)
    expect(lookups()).toEqual([])
  })

  it('belongs to one chat and one connection', async () => {
    const words = paragraphs('old')
    const phone = await chat(words)
    const reply = await draw(words)
    await calm(phone)
    expect(lookups()).toHaveLength(6)
    await app.pc.disconnect()
    await settle(phone)
    // Without a connection every name stands for itself, and nothing can be saved.
    expect(reply.paths()).toEqual(range(0, 6))
    expect(reply.cards().every(card => card.note !== undefined && card.onSave === undefined)).toBe(true)
    await phone.show()
    await calm(phone)
    expect(lookups()).toEqual(range(0, 6))
    expect(reply.cards().every(card => card.note === undefined && card.onSave !== undefined)).toBe(true)
    // Another chat was open: files may have changed meanwhile.
    reply.remove()
    await Promise.all([phone.open('thread-2'), settle(phone)])
    await phone.show()
    await draw(words)
    await calm(phone)
    expect(lookups()).toEqual(range(0, 6))
  })
})

it('a card without its file is looked up again after every turn, its neighbours are not', async () => {
  const late = file('late', 1)
  const words = `[有](${file('old', 1).replace(' ', '%20')}) [没有](${late.replace(' ', '%20')}) \`没有的名字.xlsx\``
  const phone = await chat(words)
  const reply = await draw(words)
  await calm(phone)
  const { fileMissing } = (await import('../src/locales/i18n')).strings.tools
  expect(lookups()).toEqual([file('old', 1), late, '没有的名字.xlsx'])
  expect(reply.cards().map(card => card.note)).toEqual([undefined, fileMissing])
  await turn(phone)
  expect(lookups()).toEqual([late])
  await mkdir(join(project, 'late'))
  await writeFile(join(project, late), 'late')
  await turn(phone)
  expect(lookups()).toEqual([late])
  expect(reply.cards().map(card => [card.note, card.onSave !== undefined])).toEqual([[undefined, true], [undefined, true]])
  await turn(phone)
  expect(lookups()).toEqual([])
})
