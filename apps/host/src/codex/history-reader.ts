import { slices, type Steps } from '../event-loop.js'
import { RpcError } from '../safe-error.js'
import { CODEX_THREAD_UNMATERIALIZED } from './app-server.js'
import { array, isRecord, normalizeTime, string, type JsonRecord } from './virtual-values.js'

/** Parsing an answer cannot be interrupted, so more than one turn or item may not be larger than this. */
const MAX_PAGE_BYTES = 128 * 1024 * 1024
/** The next page is chosen so that it becomes about this large. */
const WANTED_PAGE_SIZE = 64 * 1024 * 1024
/** Enough for the first screen of a phone. */
const FIRST_TURNS = 10
/** CodeX allows no more in one page. */
const MAX_PAGE_LIMIT = 100
const GROWTH = 4
const MAX_PAGES = 1_000
const STEPS_LEFT_OUT = 'This turn is too large to be loaded completely. Its steps are left out.'

/** The request for one page of turns. What is finished does not change, so later it returns the same turns again. */
export interface HistoryPlace {
  readonly limit: number
  readonly sortDirection: 'desc' | 'asc'
  readonly itemsView: 'full' | 'notLoaded' | 'summary'
  readonly cursor?: string
}

export interface HistoryTurn extends JsonRecord {
  id: string
  items: JsonRecord[]
}

export interface HistoryPage {
  /** Oldest first. */
  turns: HistoryTurn[]
  /** The request that returned them. */
  place?: HistoryPlace
  /** The page before this one. Missing at the beginning of the chat. */
  before?: HistoryPlace
}

export interface HistoryAccess {
  call(method: string, params: JsonRecord, maxBytes?: number): Promise<unknown>
  /** Takes over the items of a turn as soon as they are there, for example without their pictures. */
  take(turnId: string, items: JsonRecord[], place: HistoryPlace | undefined): Steps<JsonRecord[]>
  /** Whether nothing else of a turn is needed. */
  enough?(): boolean
  /** One way to read the chat does not work. The next one is tried, or the chat is empty. */
  failed(stage: string, error: unknown): void
}

/** The request for the newest turns, if they are about as large as before. */
export const newestAgain = ({ before }: HistoryPage): HistoryPlace | undefined =>
  before && { limit: Math.min(FIRST_TURNS, before.limit), sortDirection: before.sortDirection, itemsView: before.itemsView }

/** The turns of one answer in the direction of its request, and the place at which that direction goes on. */
interface TurnPage { turns: HistoryTurn[]; place: HistoryPlace; next?: HistoryPlace }

interface ItemPage { items: JsonRecord[]; next?: string; limit: number }

/**
 * Reads a chat from CodeX, the newest turns first. For every page of an older chat CodeX goes through the whole
 * file, and it sends a page as one message. So there are few pages, and their size is limited.
 */
export class CodexHistoryReader {
  constructor(private readonly threadId: string, private readonly access: HistoryAccess) {}

  /** The turns at a place, or the newest ones. */
  async page(place?: HistoryPlace): Promise<HistoryPage> {
    if (place !== undefined) return this.turns(place)
    for (const itemsView of ['full', 'notLoaded'] as const) {
      try {
        const newest = await this.turns({ limit: FIRST_TURNS, sortDirection: 'desc', itemsView })
        return await this.isTheEnd(newest) ? newest : await this.fromTheBeginning(itemsView)
      } catch (error) {
        if (!isUnmaterializedThreadError(error) && !isRefused(error)) throw error
        this.access.failed(`turns-${itemsView}`, error)
        // A new chat has no turns until its first message.
        if (isUnmaterializedThreadError(error)) return { turns: [] }
      }
    }
    return this.wholeThread()
  }

  /** The whole chat, page by page. */
  async all(): Promise<HistoryTurn[]> {
    const pages: HistoryTurn[][] = []
    for (let page = await this.page(); ; page = await this.page(page.before)) {
      pages.push(page.turns)
      if (page.before === undefined) return pages.reverse().flat()
      if (pages.length === MAX_PAGES) throw new RpcError('PAYLOAD_TOO_LARGE', 'Codex history exceeds the page limit.')
    }
  }

  /** One turn alone. Only newer chats have pages of items. */
  async turn(id: string, place?: HistoryPlace): Promise<HistoryTurn> {
    return { id, items: (await this.items(id, this.itemPage(id), place)).items }
  }

  private async turns(asked: HistoryPlace): Promise<HistoryPage> {
    const { turns, place, next } = await this.read(asked)
    if (place.sortDirection === 'asc') return { turns, place }
    return { turns: turns.reverse(), place, ...(next === undefined ? {} : { before: next }) }
  }

  private async read(asked: HistoryPlace): Promise<TurnPage> {
    let page: { rows: JsonRecord[]; next?: string; place: HistoryPlace }
    try {
      page = await this.request(asked)
    } catch (error) {
      if (!isTooLarge(error)) throw error
      return this.largeTurn(asked)
    }
    const { rows, next, place } = page
    const { turns, size } = await this.withItems(rows, place)
    return { turns, place, ...(next === undefined ? {} : { next: { ...place, limit: nextLimit(place.limit, size, rows.length), cursor: next } }) }
  }

  /** CodeX cannot send this turn as one message. */
  private async largeTurn(asked: HistoryPlace): Promise<TurnPage> {
    const ways: Array<[HistoryPlace['itemsView'], (row: JsonRecord) => JsonRecord]> = [
      ['notLoaded', row => row],
      // An older chat has no pages of items. What the turn says is shown, else only that it is there.
      ['summary', withoutSteps],
      ['notLoaded', row => withoutSteps({ ...row, items: [] })],
    ]
    for (const [itemsView, changed] of ways) {
      try {
        const { rows, next, place } = await this.request({ ...asked, limit: 1, itemsView })
        const { turns } = await this.withItems(rows.map(changed), place)
        return { turns, place, ...(next === undefined ? {} : { next: { ...asked, limit: 1, cursor: next } }) }
      } catch (error) {
        if (!isTooLarge(error) && !isRefused(error)) throw error
        this.access.failed('large-turn', error)
      }
    }
    throw new RpcError('CODEX_RESPONSE_TOO_LARGE', 'A turn of this CodeX chat is too large to be loaded.')
  }

  /**
   * Whether this first page has the newest turns. A CodeX that ignores the direction begins with the oldest one
   * instead, and then that is also what comes first in the other direction.
   */
  private async isTheEnd({ turns, before }: HistoryPage): Promise<boolean> {
    if (turns.length < 2 && before === undefined || isInOrder(turns)) return true
    const { rows } = await this.request({ limit: 1, sortDirection: 'asc', itemsView: 'notLoaded' })
    return rows[0]?.id !== turns.at(-1)?.id
  }

  /** The newest turns of such a CodeX only come after the whole chat. A cursor is only good for the direction it came with. */
  private async fromTheBeginning(itemsView: HistoryPlace['itemsView']): Promise<HistoryPage> {
    const turns: HistoryTurn[] = []
    let place: HistoryPlace | undefined = { limit: FIRST_TURNS, sortDirection: 'asc', itemsView }
    for (let pages = 0; place !== undefined; pages += 1) {
      if (pages === MAX_PAGES) throw new RpcError('PAYLOAD_TOO_LARGE', 'Codex history exceeds the page limit.')
      const page: TurnPage = await this.read(place)
      turns.push(...page.turns)
      place = page.next
    }
    return { turns }
  }

  private async wholeThread(): Promise<HistoryPage> {
    let result: unknown
    try {
      result = await this.access.call('thread/read', { threadId: this.threadId, includeTurns: true })
    } catch (error) {
      // A failed read is not an empty conversation: a phone would replace what it has shown before.
      if (isUnmaterializedThreadError(error) || isHistoryReadRecoverable(error)) this.access.failed('thread-read-full', error)
      if (isUnmaterializedThreadError(error)) return { turns: [] }
      throw error
    }
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : {}
    if (thread.id !== this.threadId || !Array.isArray(thread.turns)) throw invalid('Thread history')
    const rows = thread.turns.map(turn => {
      if (!isRecord(turn) || typeof turn.id !== 'string') throw invalid('Thread history content')
      return { ...turn, itemsView: 'full' }
    })
    return { turns: (await this.withItems(rows, undefined)).turns }
  }

  /** Every turn with its items, in the order of the rows, and about how large they were. */
  private async withItems(rows: readonly JsonRecord[], place: HistoryPlace | undefined): Promise<{ turns: HistoryTurn[]; size: number }> {
    // Pages of items do not depend on each other, so a chat does not wait for one turn after the other.
    const pages = rows.map(row => row.itemsView === 'full' || row.itemsView === undefined && place?.itemsView === 'full' && Array.isArray(row.items)
      ? undefined : this.itemPage(string(row.id)!))
    for (const page of pages) page?.catch(() => undefined)
    const work = slices()
    const turns: HistoryTurn[] = []
    let size = 0
    for (const [index, row] of rows.entries()) {
      const id = string(row.id)!
      const page = pages[index]
      const read = page === undefined ? await work(this.taken(id, records(row.items), place)) : await this.items(id, page, place, work)
      turns.push({ ...row, id, items: read.items })
      size += read.size
    }
    return { turns, size }
  }

  private async items(turnId: string, first: Promise<ItemPage>, place: HistoryPlace | undefined, work = slices()): Promise<{ items: JsonRecord[]; size: number }> {
    const items: JsonRecord[] = []
    let size = 0
    let page = await first
    for (let pages = 1; ; pages += 1) {
      const read = await work(this.taken(turnId, page.items, place))
      items.push(...read.items)
      size += read.size
      if (page.next === undefined || this.access.enough?.()) return { items, size }
      // A turn that is not complete must not look like one.
      if (pages === MAX_PAGES) throw new RpcError('PAYLOAD_TOO_LARGE', 'Codex history exceeds the page limit.')
      page = await this.itemPage(turnId, page.next, nextLimit(page.limit, read.size, page.items.length))
    }
  }

  private *taken(turnId: string, items: JsonRecord[], place: HistoryPlace | undefined): Steps<{ items: JsonRecord[]; size: number }> {
    let size = 0
    for (const item of items) {
      size += sizeOf(item)
      yield
    }
    return { items: yield* this.access.take(turnId, items, place), size }
  }

  private async itemPage(turnId: string, cursor?: string, wanted = MAX_PAGE_LIMIT): Promise<ItemPage> {
    const { answer, limit } = await fitting(wanted, (limit, maxBytes) => this.access.call('thread/items/list', {
      threadId: this.threadId, turnId, limit, sortDirection: 'asc', ...(cursor === undefined ? {} : { cursor }),
    }, maxBytes))
    const { rows, next } = pageOf(answer, cursor)
    return { limit, next, items: records(rows.map(row => row.item)) }
  }

  private async request(asked: HistoryPlace): Promise<{ rows: JsonRecord[]; next?: string; place: HistoryPlace }> {
    const { answer, limit } = await fitting(asked.limit, (limit, maxBytes) =>
      this.access.call('thread/turns/list', { threadId: this.threadId, ...asked, limit }, maxBytes))
    const { rows, next } = pageOf(answer, asked.cursor)
    for (const { id, itemsView, items } of rows) {
      if (typeof id !== 'string' || id === '' || itemsView === 'full' && !Array.isArray(items)) throw invalid('history Turn')
    }
    return { rows, next, place: { ...asked, limit } }
  }
}

/** Asks for less as long as the answer is too large. A single row may be as large as CodeX can send it. */
async function fitting(wanted: number, ask: (limit: number, maxBytes?: number) => Promise<unknown>): Promise<{ answer: unknown; limit: number }> {
  for (let limit = wanted; ; limit = Math.ceil(limit / GROWTH)) {
    try {
      return { limit, answer: await ask(limit, limit === 1 ? undefined : MAX_PAGE_BYTES) }
    } catch (error) {
      if (limit === 1 || !isTooLarge(error)) throw error
    }
  }
}

function nextLimit(limit: number, size: number, rows: number): number {
  return Math.max(1, Math.min(MAX_PAGE_LIMIT, limit * GROWTH, Math.floor(WANTED_PAGE_SIZE * Math.max(1, rows) / Math.max(1, size))))
}

function pageOf(answer: unknown, cursor: string | undefined): { rows: JsonRecord[]; next?: string } {
  if (!isRecord(answer) || !Array.isArray(answer.data)) throw invalid('history page')
  const next = answer.nextCursor ?? ''
  if (typeof next !== 'string' || next !== '' && next === cursor) throw invalid('history cursor')
  return { rows: records(answer.data), ...(next === '' ? {} : { next }) }
}

function records(values: unknown): JsonRecord[] {
  return array(values).map(value => {
    if (!isRecord(value)) throw invalid('history Item')
    return value
  })
}

const invalid = (what: string): RpcError => new RpcError('CODEX_INVALID_RESPONSE', `Codex App Server returned an invalid ${what}.`)

/** Whether the times of these turns show it. A turn of an older chat may have none, and that says nothing about its place. */
function isInOrder(turns: readonly HistoryTurn[]): boolean {
  const times = turns.map(({ startedAt }) => normalizeTime(startedAt)).filter(time => time > 0)
  return times.every((time, index) => index === 0 || time >= times[index - 1]!) && times[0]! < times.at(-1)!
}

/** The first message and the last answer of a turn, and that there was more. */
function withoutSteps(turn: JsonRecord): JsonRecord {
  const items = records(turn.items)
  const answer = items.findLastIndex(item => item.type === 'agentMessage')
  const note = { id: 'steps-left-out', type: 'error', text: STEPS_LEFT_OUT }
  return { ...turn, itemsView: 'full', items: answer < 0 ? [...items, note] : [...items.slice(0, answer), note, ...items.slice(answer)] }
}

/** Roughly the length of a value as JSON. */
function sizeOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (typeof value !== 'object' || value === null) return 0
  let size = 0
  for (const child of Object.values(value)) size += 8 + sizeOf(child)
  return size
}

const codeOf = (error: unknown): string | undefined => error instanceof RpcError ? error.code : undefined
const isTooLarge = (error: unknown): boolean => codeOf(error) === 'CODEX_RESPONSE_TOO_LARGE'

/** A new Thread is materialized by its first user message; before that its turn list is unavailable. */
const isUnmaterializedThreadError = (error: unknown): boolean => codeOf(error) === CODEX_THREAD_UNMATERIALIZED

/**
 * CodeX does not take this request: another version or format, or a place that is gone. Only this is a reason to
 * read in another way. A busy or slow CodeX must not look like an empty chat.
 */
export const isRefused = (error: unknown): boolean => ['METHOD_NOT_ALLOWED', 'METHOD_NOT_FOUND', 'CODEX_UPSTREAM_ERROR'].includes(codeOf(error) ?? '')

export const isHistoryReadRecoverable = (error: unknown): boolean =>
  isRefused(error) || ['CODEX_REQUEST_TIMEOUT', 'CODEX_THREAD_BUSY'].includes(codeOf(error) ?? '')
