import type { RemoteClientCore } from '@dsh-remote/client-core'

type Input = { type: 'text'; text: string } | { type: 'image'; url: string }

/** The scripted CodeX, see apps/host/test/codex-fixture.mjs. */
export interface ScriptedCodex {
  turns: Array<{ id: string; status: string; startedAt: number | null; items: Array<{ live: Record<string, unknown>; disk: Record<string, unknown> }> }>
  calls: Array<{ method: string; params: Record<string, unknown> }>
  silent: boolean
  confirms: boolean
  lag: number
  root: string
  path: string | null
  slowDisk(): () => void
  app: {
    inbound(message: unknown): void
    lost(code: string): void
    call(method: string, params: Record<string, unknown>): Promise<unknown>
    respond(id: number, result: unknown): Promise<void>
  }
  domain: any
  last(): ScriptedCodex['turns'][number]
  begin(input: Input[]): void
  steer(input: Input[]): void
  answer(): { more(delta: string): void; store(): void; done(): void }
  say(text: string, parts?: number): void
  tool(item: Record<string, unknown>): void
  /** Returns the id of the message. */
  ask(questions: Array<{ title: string; options: string[] | null }>, disk?: Record<string, unknown> | null): string
  /** `answers` has what CodeX was told. */
  request(method: string, params: Record<string, unknown>): { id: number; readonly answers: unknown[] }
  finish(status?: string, error?: unknown): void
  turn(input: Input[], answer: string): void
  elsewhere(input: Input[], answer: string, timed?: boolean): void
  emit(method: string, params: Record<string, unknown>): void
  settled(): Promise<void>
}

export interface Pc {
  codex: ScriptedCodex
  timeline: boolean
  replyDownloads: boolean
  sent: Array<[name: string, bytes: number]>
  loseAfter?: number
  before?: (method: string, params: any) => Promise<string | undefined>
  line?: Promise<void>
  connections: number
  dial(deviceId?: string): Promise<RemoteClientCore>
  restart(): Promise<void>
  stop(): Promise<void>
  disconnect(): Promise<void>
}

export function createPc(options?: { timeline?: boolean; interactions?: boolean; paged?: boolean; legacy?: boolean; directions?: boolean; uuids?: boolean; pageTurns?: number; others?: string[]; folders?: Record<string, string> }): Promise<Pc>
export function connectionTo(pc: () => Pc): new () => object
export function png(bytes: number, fill?: number): string
export function image(bytes: number, fill?: number): Input
export function text(value: string): Input
