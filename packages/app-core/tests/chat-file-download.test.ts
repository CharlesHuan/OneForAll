import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app, SESSION, settle, startApp, useTestPc, type Phone } from './helpers/codex-phone'
import { text } from './helpers/codex-pc.mjs'
import { workbook } from './helpers/workbook'

// From the words of an agent to a file in the downloads of the phone: the whole app and the real Host with its checks and
// real files. Only CodeX, the network and the storage of Android are replaced, and nobody looks at a screen.
const { storage } = vi.hoisted(() => ({ storage: { cache: new Map<string, Uint8Array>(), downloads: [] as [name: string, digest: string][] } }))
vi.mock('expo-file-system', () => ({
  FileMode: { WriteOnly: 'w' }, Paths: { cache: 'file:///cache' },
  File: class {
    uri: string
    constructor(folder: string, name: string) { this.uri = `${folder}/${name}` }
    create() { storage.cache.set(this.uri, new Uint8Array()) }
    get exists() { return storage.cache.has(this.uri) }
    get size() { return storage.cache.get(this.uri)!.byteLength }
    delete() { storage.cache.delete(this.uri) }
    open() { return { close() {}, writeBytes: (bytes: Uint8Array) => { storage.cache.set(this.uri, Buffer.concat([storage.cache.get(this.uri)!, bytes])) } } }
  },
}))
vi.mock('../src/ui/pixel', async () => (await import('./mock-pixel')).pixelMock)
vi.mock('../src/ui/theme-context', () => ({}))
vi.mock('../src/ui/chat-image', () => ({}))
vi.mock('../src/ui/code-block', () => ({}))
vi.mock('../src/ui/dsh-icons', () => ({}))
vi.mock('../src/ui/file-card', () => ({}))
vi.mock('../src/ui/icons', () => ({}))
vi.mock('../src/ui/math-formula', () => ({}))
vi.mock('../src/ui/mermaid/mermaid-block', () => ({}))
vi.mock('../src/ui/quote-preview', () => ({}))

// A real delivery must not be in AppData, the default Windows temporary directory, nor behind a link like that of macOS.
const base = realpathSync(mkdtempSync(join(process.platform === 'win32' ? process.cwd() : tmpdir(), 'chat-files-')))
const project = join(base, '示例 项目')
const second = join(base, 'second')
const outside = join(base, 'outside')
const OTHER = 'codex:thread-2'
const name = '月度 报告.xlsx'
const report = join(project, '表格结果', name)
// More than two parts of a transfer, and not a multiple of them.
const content = workbook(9_000)
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

const delivered = randomUUID()
useTestPc({ others: ['thread-2', delivered], folders: { 'thread-1': project, 'thread-2': second, [delivered]: project } })
beforeEach(async () => {
  storage.cache.clear()
  storage.downloads.length = 0
  app.native.DshRemoteDownloads = {
    supported: true,
    prepare: async (source: string, file: string) => { storage.cache.set(`content://${file}`, storage.cache.get(source)!); return `content://${file}` },
    finish: async (uri: string, publish: boolean) => {
      if (publish) storage.downloads.push([uri.slice(10), digest(storage.cache.get(uri)!)])
      storage.cache.delete(uri)
    },
  }
  for (const folder of [join(project, '表格结果'), join(second, '表格结果'), outside]) await mkdir(folder, { recursive: true })
  await writeFile(report, content)
})
afterAll(() => rm(base, { recursive: true, force: true }))

/** Files take real time, while the clock of the tests stands still. */
async function until(done: () => boolean) {
  for (let turn = 0; !done(); turn += 1) {
    if (turn > 5_000) throw new Error('This does not happen.')
    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(1)
  }
}

/** The chat on the phone, after CodeX has answered with these words. */
async function chat(words: string): Promise<Phone> {
  app.pc.codex.turn([text('请生成表格')], words)
  const phone = await startApp()
  await phone.show()
  return phone
}

/** What the chat offers below an answer, and the downloads of this chat. */
async function files(phone: Phone, words: string, sessionId = SESSION) {
  const { extractReferencedFiles, parseMarkdownBlocks } = await import('../src/ui/markdown')
  const { chooseFileCards, fileProblem } = await import('../src/screens/chat/message-file-cards')
  const { sessionFileStatCache } = await import('../src/services/file-stat-cache')
  const { getConnectionGeneration, requireSessionTools } = await import('../src/state/store')
  const { createDownload } = await import('../src/screens/workspace-download')
  const named = extractReferencedFiles(parseMarkdownBlocks(phone.row(words).text, { current: undefined }))
  const states: Parameters<typeof chooseFileCards>[1] = Object.fromEntries(await Promise.all(named.map(async ({ path }) => [path,
    await sessionFileStatCache.lookup(getConnectionGeneration(), sessionId, path, (id, file, signal) => requireSessionTools(id).statFile(id, file, signal))])))
  const downloads = createDownload(sessionId)
  return {
    cards: chooseFileCards(named, states, true).cards.map(path => ({ path, problem: fileProblem(states[path]) })),
    downloads,
    async save(path: string) {
      await downloads.save(path)
      return downloads.get()
    },
  }
}

const strings = async () => (await import('../src/locales/i18n')).strings.tools

describe('a file an agent made', () => {
  it('asks on the phone only after a tap, saves only the delivered file, and requires fresh consent on retry', async () => {
    vi.stubEnv('CODEX_HOME', base)
    const { Alert } = await import('react-native')
    const previous = Alert.alert
    const prompts: string[] = []
    const decisions = [false, true, true]
    Alert.alert = (_title, body, buttons) => {
      prompts.push(body!)
      buttons![decisions.shift() ? 1 : 0]!.onPress?.()
    }
    try {
      app.pc.replyDownloads = true
      const dir = join(base, 'sessions', '2026', '04', '10')
      await mkdir(dir, { recursive: true })
      const file = join(outside, '二次生成 ' + name)
      await writeFile(file, content)
      const words = '[下载报告](' + pathToFileURL(file) + ')'
      const now = vi.getRealSystemTime()
      vi.setSystemTime(now + 1000)
      app.pc.codex.path = toNamespacedPath(join(dir, 'rollout-2026-04-10T11-22-33-' + delivered + '.jsonl'))
      await writeFile(app.pc.codex.path, [
        { type: 'session_meta', payload: { id: delivered } },
        { timestamp: new Date(now + 500).toISOString(), type: 'event_msg', payload: {
          type: 'task_complete', turn_id: 'turn-1', started_at: Math.floor(now / 1000) - 10, last_agent_message: words,
        } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n')
      const phone = await chat(words)
      const opened = phone.open(delivered)
      await settle(phone)
      await opened
      const session = 'codex:' + delivered
      const { cards, save } = await files(phone, words, session)
      const path = cards[0]!.path
      expect(cards[0]!.problem).toBe('outside')
      const { canRequestReplyFile } = await import('../src/screens/workspace-download')
      expect(canRequestReplyFile(session, path, 'outside-root')).toBe(true)
      expect(canRequestReplyFile(session, path, 'protected-path')).toBe(false)
      expect(canRequestReplyFile('acp:other', path, 'outside-root')).toBe(false)
      expect(prompts).toEqual([])
      expect(await save(path)).toMatchObject({ phase: 'cancelled' })
      expect([storage.downloads, storage.cache.size]).toEqual([[], 0])
      const answers = app.pc.sent.length
      expect(await save(path)).toMatchObject({ phase: 'done', written: content.length })
      // A refusal leads to the question. Then it takes as many answers as a file of the workspace: the size, each part, the size again.
      expect(app.pc.sent.length - answers).toBe(1 + 2 + Math.ceil(content.length / (512 * 1024)))
      expect(storage.downloads).toEqual([['二次生成 ' + name, digest(content)]])
      expect(storage.cache.size).toBe(0)
      const otherFile = join(outside, '未提供.xlsx')
      await writeFile(otherFile, content)
      expect(await save(otherFile)).toMatchObject({ phase: 'error', message: (await strings()).replyFileUnverified })
      expect(prompts).toHaveLength(3)
      expect(prompts.slice(0, 2).every(body => body.endsWith(path))).toBe(true)
      expect(storage.downloads).toHaveLength(1)
      // A confirmation left on screen cannot authorize a download after switching chats.
      let accept: (() => void) | undefined
      Alert.alert = (_title, _body, buttons) => { accept = () => buttons![1]!.onPress?.() }
      const waiting = save(path)
      await until(() => !!accept)
      const switched = phone.open('thread-2')
      await settle(phone)
      await switched
      accept!()
      expect(await waiting).toMatchObject({ phase: 'cancelled' })
      expect(storage.downloads).toHaveLength(1)
      expect(storage.cache.size).toBe(0)
    } finally {
      Alert.alert = previous
      vi.unstubAllEnvs()
    }
  })

  it.each([
    ['a full path', `已生成：${report}`],
    ['a full path in inline code', `已生成 \`${report}\`。`],
    ['a link with blanks', `[下载报告](${report})`],
    ['an encoded link', `[下载报告](${encodeURI(report)})`],
    ['a file: link', `[下载报告](${pathToFileURL(report)})`],
    ['a relative path in inline code', `已生成 \`表格结果/${name}\`。`],
    ['a relative link', `[下载报告](表格结果/${name})`],
    ['the line of a code block', `输出：\n\n\`\`\`\n${report}\n\`\`\``],
  ])('arrives unchanged when the answer has %s', async (_kind, words) => {
    const phone = await chat(words)
    const received = app.pc.sent.length
    const { cards, save } = await files(phone, words)
    expect(cards).toEqual([{ path: expect.stringContaining(name), problem: undefined }])
    // Before the tap only the name and the size were asked for, and the chat holds nothing but the words.
    expect(app.pc.sent.slice(received).reduce((sum, [, bytes]) => sum + bytes, 0)).toBeLessThan(5_000)
    expect(JSON.stringify(phone.rows()).length).toBeLessThan(5_000)
    expect(await save(cards[0]!.path)).toMatchObject({ phase: 'done', name, written: content.length, message: (await strings()).savedToDownloads })
    expect(storage.downloads).toEqual([[name, digest(content)]])
    expect(storage.cache.size).toBe(0)
  })

  it('can still be fetched from the history, after both sides were started again', async () => {
    const words = `已生成 \`${report}\` 和 [说明](表格结果/说明.pdf)`
    await writeFile(join(project, '表格结果', '说明.pdf'), '%PDF-1.4 demo')
    const before = await chat(words)
    await app.pc.restart()
    const phone = await before.startAgain()
    await phone.show()
    const { cards, downloads } = await files(phone, words)
    expect(cards.map(card => card.problem)).toEqual([undefined, undefined])
    // Two taps in a row, and one of them twice.
    const [first, last] = cards.map(card => card.path) as [string, string]
    const saving = downloads.save(first)
    void downloads.save(last)
    void downloads.save(last)
    expect([first, last].map(downloads.pending)).toEqual([true, true])
    await saving
    await until(() => downloads.get()?.phase === 'done' && !downloads.pending(last))
    expect(storage.downloads).toEqual([[name, digest(content)], ['说明.pdf', digest(Buffer.from('%PDF-1.4 demo'))]])
  })

  it('can be saved when it is too long to be shown', async () => {
    const path = '表格结果/明细.csv'
    const long = Buffer.alloc(4 * 1024 * 1024 + 1, '日期,数量\n')
    await writeFile(join(project, path), long)
    const words = `已生成 \`${path}\``
    const phone = await chat(words)
    const { requireSessionTools } = await import('../src/state/store')
    const { sessionToolsError } = await import('../src/screens/session-tools-error')
    expect(await requireSessionTools(SESSION).readFile(SESSION, path).catch(error => sessionToolsError(error))).toBe((await strings()).tooLarge)
    const { save } = await files(phone, words)
    expect(await save(path)).toMatchObject({ phase: 'done', written: long.length })
    expect(storage.downloads).toEqual([['明细.csv', digest(long)]])
  })

  it('is never replaced by a file of the same name', async () => {
    await writeFile(join(outside, name), 'private')
    await writeFile(join(project, name), 'another report')
    const words = `[报告](${join(outside, name)}) [旧版](sandbox:/mnt/data/${name}) [网页](https://example.com/${name}) [没有](表格结果/没有.xlsx) \`../outside/${name}\` \`别的.xlsx\``
    const phone = await chat(words)
    const { cards, downloads, save } = await files(phone, words)
    const missing = '表格结果/没有.xlsx'
    expect(cards).toEqual([{ path: join(outside, name), problem: 'outside' }, { path: missing, problem: 'missing' }])
    const { fileOutsideWorkspace, fileMissing } = await strings()
    expect(await save(join(outside, name))).toMatchObject({ phase: 'error', message: fileOutsideWorkspace })
    expect(await save(`../outside/${name}`)).toMatchObject({ phase: 'error', message: fileOutsideWorkspace })
    // A file that waits behind a failure does not hide it by starting next.
    const saving = save(missing)
    void downloads.save(name)
    expect(await saving).toMatchObject({ phase: 'error', message: fileMissing })
    expect(downloads.pending(name)).toBe(false)
    expect(storage.downloads).toEqual([])
    expect(storage.cache.size).toBe(0)
  })

  it('belongs to its own chat', async () => {
    const other = workbook(3, '另一个')
    await writeFile(join(second, '表格结果', name), other)
    const words = `\`表格结果/${name}\` \`${report}\``
    const phone = await chat(words)
    const { cards, save } = await files(phone, words, OTHER)
    // The same relative path is the file of that chat, the full path belongs to another one.
    expect(cards).toEqual([{ path: `表格结果/${name}`, problem: undefined }, { path: report, problem: 'outside' }])
    expect(await save(report)).toMatchObject({ phase: 'error', message: (await strings()).fileOutsideWorkspace })
    expect(await save(`表格结果/${name}`)).toMatchObject({ phase: 'done' })
    expect(storage.downloads).toEqual([[name, digest(other)]])
    // The PC no longer shares the project.
    app.pc.codex.root = '/elsewhere'
    storage.downloads.length = 0
    expect(await save(`表格结果/${name}`)).toMatchObject({ phase: 'error' })
    expect(storage.downloads).toEqual([])
  })

  it('is whole or not there when the connection breaks', async () => {
    const words = `已生成 \`${report}\``
    const phone = await chat(words)
    const { cards, downloads, save } = await files(phone, words)
    const path = cards[0]!.path
    let half: number | undefined
    const stop = downloads.subscribe(() => {
      const now = downloads.get()
      if (half !== undefined || !now?.written) return
      half = now.written
      void app.pc.disconnect()
    })
    void downloads.save(`表格结果/${name}`)
    void downloads.save(path)
    await until(() => downloads.get()?.phase === 'error')
    stop()
    expect(half).toBeLessThan(content.length)
    expect(downloads.get()?.message).toBe((await strings()).fileOffline)
    // What waited behind it does not start by itself later.
    expect(downloads.pending(path)).toBe(false)
    expect([storage.downloads, storage.cache.size]).toEqual([[], 0])
    await settle(phone)
    await phone.show()
    expect(await save(path)).toMatchObject({ phase: 'done', written: content.length })
    expect(storage.downloads).toEqual([[name, digest(content)]])
  })

  it('is refused when it changes during the transfer', async () => {
    const words = `已生成 \`${report}\``
    const phone = await chat(words)
    const { cards, downloads } = await files(phone, words)
    let changed: Promise<void> | undefined
    const stop = downloads.subscribe(() => { if (downloads.get()?.written) changed ??= writeFile(report, workbook(8_999)) })
    await downloads.save(cards[0]!.path)
    stop()
    await changed
    expect(downloads.get()).toMatchObject({ phase: 'error' })
    expect([storage.downloads, storage.cache.size]).toEqual([[], 0])
  })
})
