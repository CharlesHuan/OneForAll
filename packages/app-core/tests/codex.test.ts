import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import {
  createCodexTimelineState, projectCodexHistory, reduceCodexTimelineFrame, type CodexRemoteClient,
} from '@dsh-remote/client-core'
import type { ChatItem } from '../src/types'
import { codexDrawerGroups } from '../src/lib/workspace-tree'
import {
  codexPermissionPresetFromResponse,
  codexItemsToChat,
  loadCodexCatalog,
  loadCodexModels,
  loadCodexRateLimits,
  mergeCodexLive,
  readCodexHistoryPage,
  reconcileCodexSubAgentActivityCache,
} from '../src/services/codex'
import { mergeHistoryAndLive, prependHistory } from '../src/state/message-helpers'

describe('Android CodeX Remote projection', () => {
  it('reconciles old subagent cache by native agent and turn without dropping unrelated or newer calls', async () => {
    const tool = (id: string, kind: string, agentThreadId = 'child', turn = '14'): Extract<ChatItem, { kind: 'tool' }> => ({
      kind: 'tool', id, sessionId: 'codex:thread', createdAt: 0, turn,
      toolName: 'Subagent', toolKey: 'codex.subagent', state: 'finished',
      arguments: JSON.stringify({ agentThreadId, kind }),
    })
    const anchor: ChatItem = {
      ...tool('start', 'started'), nativeSeq: 3, nativeOrderSeq: 2,
      arguments: JSON.stringify({ agentThreadId: 'child', kind: 'started', activityKind: 'completed' }),
    }
    await runScenarios([
      ...['completed', 'interacted', 'interrupted'].map(kind => ({
        name: `absorbs ${kind} into the authoritative started anchor`,
        run: () => {
          const stale = { ...tool('start', 'started'), nativeSeq: 100, nativeOrderSeq: 2 }
          const cached = [stale, tool('notification', kind)]
          expect(mergeHistoryAndLive([anchor], reconcileCodexSubAgentActivityCache([anchor], cached)))
            .toEqual([anchor])
          expect(cached).toEqual([stale, tool('notification', kind)])
        },
      })),
      ...[
        { name: 'a different agent in the same turn', row: tool('other-agent', 'completed', 'other-child') },
        { name: 'the same agent in another turn', row: tool('other-turn', 'completed', 'child', '15') },
        { name: 'a real running tool after the answer', row: { ...tool('real-command', 'completed'), toolKey: 'codex.command', state: 'running' as const } },
        { name: 'a new started activity', row: { ...tool('new-start', 'started'), state: 'running' as const } },
        { name: 'a legacy tool without structured identity', row: { ...tool('unknown', 'completed'), arguments: undefined } },
      ].map(({ name, row }) => ({ name: `preserves ${name}`, run: () => {
        expect(reconcileCodexSubAgentActivityCache([anchor], [row])).toEqual([row])
      } })),
      {
        name: 'preserves notifications until their coalesced started item is in the loaded history',
        run: () => {
          const cached = [tool('notification', 'completed')]
          expect(reconcileCodexSubAgentActivityCache([], cached)).toBe(cached)
          expect(reconcileCodexSubAgentActivityCache([tool('start', 'started')], cached)).toBe(cached)
        },
      },
    ])
  })

  it('keeps orphan subagent lifecycle metadata out of tool rows while preserving real later tools', () => {
    const items = codexItemsToChat(projectCodexHistory({ id: 'thread', turns: [{ id: 'turn', items: [
      { id: 'start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child' },
      { id: 'answer', type: 'agentMessage', text: 'Done', status: 'completed' },
      { id: 'completed', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child' },
      { id: 'orphan', type: 'subAgentActivity', kind: 'interrupted', agentThreadId: 'missing-child' },
      { id: 'real-later-command', type: 'commandExecution', command: 'echo verify', status: 'completed' },
    ] }] }))
    expect(items.map(item => item.id)).toEqual([
      'start', 'answer', 'real-later-command',
    ])
    expect(items.map(item => item.kind)).toEqual(['tool', 'message', 'tool'])
  })

  it('keeps only advertised supported speed tiers and preserves an explicit standard or Fast choice', async () => {
    const request = vi.fn(async () => ({ data: [
      { id: 'with-fast', model: 'with-fast', isDefault: true, serviceTiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }] },
      { id: 'standard-only', model: 'standard-only', serviceTiers: [] },
    ] }))
    const client = { request } as unknown as CodexRemoteClient
    const accelerated = await loadCodexModels(client, { provider: 'codex', model: 'with-fast', serviceTier: 'priority' })
    expect(accelerated.groups[0]?.models[0]?.serviceTiers).toEqual([{ id: 'priority', name: 'Fast' }])
    expect(accelerated.current.serviceTier).toBe('priority')
    const standard = await loadCodexModels(client, { provider: 'codex', model: 'standard-only', serviceTier: 'default' })
    expect(standard.current.serviceTier).toBe('default')
    const unsupported = await loadCodexModels(client, { provider: 'codex', model: 'standard-only', serviceTier: 'priority' })
    expect(unsupported.current).not.toHaveProperty('serviceTier')
    expect((await loadCodexModels(client)).current).not.toHaveProperty('serviceTier')
  })

  it('shows real quota windows from short to long without treating missing data as available quota', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ windows: [
        { usedPercent: 75, windowDurationMins: 10080, resetsAt: 1796888484 },
        { usedPercent: 100, windowDurationMins: 300 },
      ] })
      .mockResolvedValueOnce({ windows: [null, { usedPercent: NaN, windowDurationMins: 300 }] })
      .mockResolvedValueOnce({})
    const client = { request } as unknown as CodexRemoteClient
    const signal = new AbortController().signal

    await expect(loadCodexRateLimits(client, signal)).resolves.toEqual([
      { remainingPercent: 0, windowDurationMins: 300 },
      { remainingPercent: 25, windowDurationMins: 10080, resetsAt: 1796888484 },
    ])
    expect(request).toHaveBeenCalledWith('account/rateLimits/read', {}, signal)
    await expect(loadCodexRateLimits(client, signal)).resolves.toEqual([])
    await expect(loadCodexRateLimits(client, signal)).rejects.toThrow()
  })

  it('keeps native rows ordered across Codex replay and consecutive tail refreshes', () => {
    const sessionId = 'codex:thread'
    const live = codexItemsToChat(projectCodexHistory({ id: 'thread', turns: [{ id: 't1', items: [
      { type: 'userMessage', id: 'q:1', content: [{ type: 'text', text: 'again' }] },
      { type: 'agentMessage', id: 'a1', text: 'first answer', status: 'completed' },
    ] }] }))
    const prompt: ChatItem = {
      kind: 'message', role: 'user', sessionId, id: 'q:1', text: 'again', createdAt: 1,
      nativeSeq: 0, nativeOrderSeq: 0, nativeRevisionSeq: 0, turn: '1',
    }
    const answer: ChatItem = {
      kind: 'message', role: 'assistant', sessionId, id: 'a1', text: 'first answer', createdAt: 2,
      nativeSeq: 1, turn: '1', codexTurnId: 't1', turnEnd: { reason: 'completed', time: 3 },
    }
    const pending: ChatItem = { kind: 'message', role: 'user', sessionId, id: 'local:next', text: 'again', createdAt: 4 }
    expect(mergeCodexLive([prompt, answer, pending], live)).toEqual([prompt, answer, pending])
    let rows = mergeHistoryAndLive([prompt, answer], mergeCodexLive([], live))
    for (let i = 2; i <= 4; i += 1) {
      const later: ChatItem = { ...answer, id: 'a' + i, text: 'new reply', nativeSeq: i }
      rows = mergeHistoryAndLive([answer, later], mergeCodexLive(rows, live))
      expect(rows.filter(row => row.id === 'q:1')).toEqual([prompt])
      expect(rows.at(-1)).toEqual(later)
      expect(rows).toHaveLength(i + 1)
    }
    expect(prependHistory([prompt, answer], rows)).toEqual(rows)
    const next = mergeCodexLive([...rows, pending], [{ ...live[0]!, id: 'q:2' }])
    expect(next.filter(row => row.kind === 'message' && row.role === 'user').map(row => row.id)).toEqual(['q:1', 'q:2'])
  })

  it('allows live content to finish without losing the original history position or details', () => {
    const sessionId = 'codex:thread'
    const user: ChatItem = { kind: 'message', role: 'user', id: 'u', sessionId, createdAt: 1, text: '' }
    const completed = { ...user, text: 'question', createdAt: 0, images: [{ attachmentId: 'image' }] }
    const rows = mergeCodexLive([user], [completed, { ...user, createdAt: 0 }])
    expect(rows[0]).toMatchObject({ text: 'question', images: completed.images, createdAt: 1 })
    const ordered = { ...user, text: 'question', nativeSeq: 0 }
    expect(mergeCodexLive([ordered], [completed])).toEqual([{ ...ordered, images: completed.images }])

    const answer: ChatItem = {
      kind: 'message', role: 'assistant', id: 'a', sessionId, text: 'hello', createdAt: 2,
      nativeSeq: 4, nativeOrderSeq: 3, turn: '1', replyGroup: '1', codexTurnId: 't1',
      usage: { inputTokens: 2, outputTokens: 1 }, feedback: 'positive', streaming: true,
    }
    const replay: ChatItem = {
      kind: 'message', role: 'assistant', id: 'a', sessionId, text: 'hel', createdAt: 0,
      turn: 't1', replyGroup: 't1', streaming: true,
    }
    expect(mergeCodexLive([answer], [replay])).toEqual([answer])
    const result = mergeCodexLive([answer], [{ ...replay, text: 'hello world', streaming: false }])
    expect(result[0]).toMatchObject({ ...answer, text: 'hello world', streaming: false })
    expect(mergeCodexLive(result, [{ ...replay, text: 'hello world' }])).toEqual(result)
  })

  it('replaces optimistic local user rows with live echoes without duplicates', async () => {
    const optimistic = (id: string, text: string): ChatItem => ({
      kind: 'message', id, sessionId: 's1', role: 'user', text, createdAt: 1,
    })
    const echo = (id: string, text: string): ChatItem => ({
      kind: 'message', id, sessionId: 's1', role: 'user', text, createdAt: 2,
    })
    await runScenarios([
      {
        name: 'a live echo replaces its matching optimistic row',
        run: () => {
          const merged = mergeCodexLive([optimistic('local:rpc-1', 'hello')], [echo('native-1', 'hello')])
          expect(merged).toEqual([echo('native-1', 'hello')])
        },
      },
      {
        name: 'queued identical-text sends each get replaced exactly once',
        run: () => {
          const merged = mergeCodexLive(
            [optimistic('local:rpc-1', 'go'), optimistic('local:rpc-2', 'go')],
            [echo('native-1', 'go'), echo('native-2', 'go')],
          )
          expect(merged.map(item => item.id)).toEqual(['native-1', 'native-2'])
        },
      },
    ])
  })

  it('keeps authorized threads outside project roots without granting their cwd workspace access', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'project/list') return {
        data: [{ id: 'project-1', name: 'Project', roots: [{ path: '/workspace/project' }], position: 0 }],
        nextCursor: null,
      }
      if (method === 'thread/list') return {
        data: [
          { id: 'thread-1', projectId: 'project-1', cwd: '/workspace/project', updatedAt: 20 },
          { id: 'thread-2', cwd: '/workspace/project/subdir', updatedAt: 10 },
          { id: 'other-thread', cwd: '/workspace/other', updatedAt: 30 },
        ],
        nextCursor: null,
      }
      throw new Error(`unexpected ${method}`)
    })

    const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)

    expect(catalog.workspaces).toMatchObject([{
      workspaceId: 'codex:project:project-1',
      backend: 'codex',
      sessionIds: ['codex:thread-1', 'codex:thread-2'],
    }])
    expect(catalog.sessions.map(session => session.sessionId)).toEqual(['codex:other-thread', 'codex:thread-1', 'codex:thread-2'])
    expect(request).toHaveBeenCalledWith('thread/list', expect.objectContaining({ modelProviders: [], archived: false }))
  })

  it('honors desktop-only and explicit unassigned membership without authorizing a project or cwd', async () => {
    await runScenarios([true, false].map(native => ({
      name: native ? 'desktop group overrides a matching native path' : 'desktop group never seeds fallback cwd roots',
      run: async () => {
        const request = vi.fn(async (method: string) => {
          if (method === 'project/list') return {
            data: native ? [{ id: 'native', name: 'Native', roots: [{ path: '/workspace' }] }] : [],
          }
          if (method !== 'thread/list') throw new Error('unexpected Codex method')
          return { data: [
            { id: 'one', name: 'One', projectId: '__eva_desktop__:a', desktopProjectName: 'Desktop', cwd: '/workspace', updatedAt: 60 },
            { id: 'two', name: 'Two', projectId: '__eva_desktop__:a', desktopProjectName: 'Desktop', updatedAt: 50 },
            { id: 'three', name: 'Three', projectId: '__eva_desktop__:b', desktopProjectName: 'Desktop', updatedAt: 40 },
            { id: 'free', name: 'Free', projectId: '__eva_unassigned__', cwd: '/workspace', updatedAt: 30 },
            { id: 'broken', name: 'Broken', projectId: '__eva_desktop__:missing', cwd: '/workspace', updatedAt: 20 },
            { id: 'old', name: 'Archived', archived: true, cwd: '/old', updatedAt: 10 },
          ] }
        })
        const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)
        expect(catalog.sessions.map(s => s.sessionId)).toEqual(['codex:one', 'codex:two', 'codex:three', 'codex:free', 'codex:broken'])
        const groups = codexDrawerGroups(catalog.workspaces, catalog.sessions, 'Unassigned')
        expect(groups.filter(group => !group.path)).toMatchObject([
          { title: 'Desktop', sessionIds: ['codex:one', 'codex:two'] },
          { title: 'Desktop', sessionIds: ['codex:three'] },
          { title: 'Unassigned', sessionIds: ['codex:free', 'codex:broken'] },
        ])
        expect(catalog.workspaces).toMatchObject(native ? [{ nativeId: 'native', path: '/workspace', sessionIds: [] }] : [])
      },
    })))
  })

  it('assigns CodeX threads by explicit project and unambiguous project roots', async () => {
    const scenarios: Array<{
      name: string
      projects: Array<{ id: string; roots: string[] }>
      threads: Array<{ id: string; cwd: string; updatedAt: number; projectId?: string }>
      expected: Record<string, string[]>
    }> = [
      {
        name: 'explicit ownership and primary drive root beat an earlier secondary root',
        projects: [
          { id: 'watch', roots: ['C:\\workspace\\watch', 'C:\\workspace\\tmp'] },
          { id: 'test', roots: ['C:\\workspace\\tmp'] },
        ],
        threads: [
          { id: 'explicit-watch', projectId: 'watch', cwd: 'C:\\workspace\\tmp', updatedAt: 30 },
          { id: 'inferred-test', cwd: '\\\\?\\C:\\WORKSPACE\\TMP\\sub', updatedAt: 20 },
          { id: 'inferred-watch', cwd: 'c:/workspace/watch', updatedAt: 10 },
        ],
        expected: {
          watch: ['codex:explicit-watch', 'codex:inferred-watch'],
          test: ['codex:inferred-test'],
        },
      },
      {
        name: 'equal primary roots do not override explicit ownership',
        projects: [
          { id: 'first', roots: ['/workspace/shared'] },
          { id: 'second', roots: ['/workspace/shared'] },
        ],
        threads: [
          { id: 'ambiguous', cwd: '/workspace/shared', updatedAt: 20 },
          { id: 'explicit', projectId: 'second', cwd: '/workspace/shared', updatedAt: 10 },
        ],
        expected: { first: [], second: ['codex:explicit'] },
      },
      {
        name: 'longer secondary root beats a shorter primary root',
        projects: [
          { id: 'base', roots: ['/workspace/repo'] },
          { id: 'nested', roots: ['/workspace/other', '/workspace/repo/sub'] },
        ],
        threads: [{ id: 'nested-thread', cwd: '/workspace/repo/sub/task', updatedAt: 20 }],
        expected: { base: [], nested: ['codex:nested-thread'] },
      },
      {
        name: 'secondary roots at indexes one and two remain tied across projects',
        projects: [
          { id: 'first', roots: ['/workspace/first', '/workspace/other', '/workspace/shared'] },
          { id: 'second', roots: ['/workspace/second', '/workspace/shared'] },
        ],
        threads: [{ id: 'ambiguous', cwd: '/workspace/shared/task', updatedAt: 20 }],
        expected: { first: [], second: [] },
      },
      {
        name: 'Windows UNC roots match extended UNC paths case-insensitively',
        projects: [{ id: 'network', roots: ['\\\\server\\Share\\repo'] }],
        threads: [{ id: 'unc-thread', cwd: '\\\\?\\unc\\SERVER\\share\\repo\\src', updatedAt: 20 }],
        expected: { network: ['codex:unc-thread'] },
      },
      {
        name: 'Windows native and forward UNC forms match case-insensitively',
        projects: [{ id: 'network', roots: ['\\\\server\\Share\\repo'] }],
        threads: [{ id: 'unc-thread', cwd: '//SERVER/share/repo/src', updatedAt: 20 }],
        expected: { network: ['codex:unc-thread'] },
      },
      {
        name: 'POSIX roots preserve case and directory boundaries',
        projects: [{ id: 'posix', roots: ['/Workspace/repo'] }],
        threads: [
          { id: 'wrong-case', cwd: '/workspace/repo/src', updatedAt: 30 },
          { id: 'correct-case', cwd: '/Workspace/repo/src', updatedAt: 20 },
          { id: 'wrong-boundary', cwd: '/Workspace/repository', updatedAt: 10 },
        ],
        expected: { posix: ['codex:correct-case'] },
      },
      {
        name: 'POSIX double slash roots preserve case',
        projects: [{ id: 'posix', roots: ['//Workspace/repo'] }],
        threads: [
          { id: 'wrong-case', cwd: '//workspace/repo/src', updatedAt: 30 },
          { id: 'correct-case', cwd: '//Workspace/repo/src', updatedAt: 20 },
        ],
        expected: { posix: ['codex:correct-case'] },
      },
    ]

    await runScenarios(scenarios.map(scenario => ({
      name: scenario.name,
      run: async () => {
        const request = vi.fn(async (method: string) => {
          if (method === 'project/list') return {
            data: scenario.projects.map((project, position) => ({
              id: project.id,
              name: project.id,
              roots: project.roots.map(path => ({ path })),
              position,
            })),
            nextCursor: null,
          }
          if (method === 'thread/list') return { data: scenario.threads, nextCursor: null }
          throw new Error('unexpected Codex method')
        })

        const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)
        expect(Object.fromEntries(catalog.workspaces.map(workspace => [workspace.nativeId!, workspace.sessionIds])))
          .toEqual(scenario.expected)
        expect(catalog.sessions.map(session => session.sessionId).sort())
          .toEqual(scenario.threads.map(thread => `codex:${thread.id}`).sort())
        const groups = codexDrawerGroups(catalog.workspaces, catalog.sessions, 'Unassigned')
        expect(groups.flatMap(group => group.sessionIds).sort()).toEqual(catalog.sessions.map(s => s.sessionId).sort())
      },
    })))
  })

  it('derives exact cwd workspaces for unavailable and empty project listings', async () => {
    const rows = ['empty', 'unsupported'] as const
    await runScenarios(
      rows.map((row, index) => {
        const projectListMode = row
        return {
          name: scenarioName('derives exact thread cwd workspaces when project/list is %s', row, index),
          run: async () => {
            const request = vi.fn(async (method: string) => {
              if (method === 'project/list') {
                if (projectListMode === 'unsupported') {
                  throw Object.assign(new Error('The requested Codex method is not available over Remote.'), {
                    code: 'METHOD_NOT_ALLOWED',
                  })
                }
                return { data: [], nextCursor: null }
              }
              if (method === 'thread/list')
                return {
                  data: [
                    { id: 'thread-1', cwd: '/workspace/project', updatedAt: 20 },
                    { id: 'thread-2', cwd: '/workspace/other', updatedAt: 10 },
                    { id: 'no-cwd', name: 'No cwd', updatedAt: 30 },
                  ],
                  nextCursor: null,
                }
              throw new Error(`unexpected ${method}`)
            })

            const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)

            expect(catalog.workspaces).toEqual([
              expect.objectContaining({ path: '/workspace/project', sessionIds: ['codex:thread-1'] }),
              expect.objectContaining({ path: '/workspace/other', sessionIds: ['codex:thread-2'] }),
            ])
            expect(catalog.sessions.map((session) => session.sessionId)).toEqual([
              'codex:no-cwd',
              'codex:thread-1',
              'codex:thread-2',
            ])
          },
        }
      }),
    )
  })

  it('deduplicates native thread snapshots across pages before workspace projection', async () => {
    const thread = (id: string, updatedAt: number, cwd = '/workspace/current') => ({
      id, name: 'Same title', cwd, createdAt: 1, updatedAt, status: { type: 'idle' },
    })
    const newest = thread('repeated', 30)
    const pages = [
      {data: [thread('repeated', 10, '/workspace/stale'), thread('repeated', 20), thread('different-id', 5), thread('archived', 1)], nextCursor: 'second'},
      {data: [newest, thread('repeated', 15), {...thread('archived', 40), archived: true}], nextCursor: null},
    ]
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'project/list') return {data: [], nextCursor: null}
      if (method === 'thread/list') return pages[params?.cursor === 'second' ? 1 : 0]
      throw new Error(`unexpected ${method}`)
    })
    const client = {request} as unknown as CodexRemoteClient
    const catalog = await loadCodexCatalog(client)
    expect(catalog.sessions.map(s => s.sessionId)).toEqual(['codex:repeated', 'codex:different-id'])
    expect(catalog.sessions[0]).toMatchObject({title: 'Same title', cwd: '/workspace/current', updatedAt: 30_000})
    expect(catalog.workspaces.filter(w => w.sessionIds.length)).toMatchObject([
      {path: '/workspace/current', sessionIds: ['codex:repeated', 'codex:different-id']},
    ])
    expect(catalog.workspaces.some(w => w.path === '/workspace/stale')).toBe(false)
    expect(await loadCodexCatalog(client)).toEqual(catalog)
  })

  it('uses a complete tail-turn window while preserving bounded older-page and compatibility requests', async () => {
    const page = { header: { id: 'codex:thread-1' }, records: [], hasMore: true }
    const signal = new AbortController().signal
    await runScenarios([
      ...[
        { name: 'tail turn', beforeSeq: undefined, params: { threadId: 'thread-1', turnWindow: { minMessages: 16, minTurns: 1 } } },
        { name: 'older numeric boundary', beforeSeq: 5, params: { threadId: 'thread-1', beforeSeq: 5, maxMessages: 16 } },
        { name: 'zero numeric boundary', beforeSeq: 0, params: { threadId: 'thread-1', beforeSeq: 0, maxMessages: 16 } },
      ].map(scenario => ({ name: scenario.name, run: async () => {
        const request = vi.fn(async () => page)
        await readCodexHistoryPage({ request } as unknown as CodexRemoteClient, 'thread-1', scenario.beforeSeq, 16, signal)
        expect(request).toHaveBeenCalledTimes(1)
        expect(request).toHaveBeenCalledWith('dsh/sessionHistory', scenario.params, signal)
      } })),
      { name: 'legacy Host rejects turnWindow explicitly', run: async () => {
        const request = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Unsupported turn window'), { code: 'INVALID_MESSAGE' }))
          .mockResolvedValueOnce(page)
        await expect(readCodexHistoryPage({ request } as unknown as CodexRemoteClient, 'thread-1', undefined, 16, signal))
          .resolves.toMatchObject({ hasMore: true })
        expect(request.mock.calls).toEqual([
          ['dsh/sessionHistory', { threadId: 'thread-1', turnWindow: { minMessages: 16, minTurns: 1 } }, signal],
          ['dsh/sessionHistory', { threadId: 'thread-1', maxMessages: 16 }, signal],
        ])
      } },
      ...['UNAUTHORIZED', 'TRANSPORT_CLOSED'].map(code => ({ name: `does not retry ${code}`, run: async () => {
        const error = Object.assign(new Error(code), { code })
        const request = vi.fn().mockRejectedValue(error)
        await expect(readCodexHistoryPage({ request } as unknown as CodexRemoteClient, 'thread-1', undefined, 16))
          .rejects.toBe(error)
        expect(request).toHaveBeenCalledTimes(1)
      } })),
    ])
  })

  it('accepts only the bounded native History page shape', async () => {
    const client = {
      request: vi.fn(async () => ({
        header: { id: 'codex:thread-1' },
        records: [{
          type: 'event',
          event: { type: 'assistant/message', seq: 4, time: 10, data: { message: { id: 'a1' } } },
        }],
        hasMore: true,
        activeTurnId: 'turn-1',
      })),
    } as unknown as CodexRemoteClient

    await expect(readCodexHistoryPage(client, 'thread-1', 5, 20)).resolves.toMatchObject({
      hasMore: true,
      activeTurnId: 'turn-1',
      events: [{ event: { type: 'assistant/message', seq: 4 } }],
    })
    expect(client.request).toHaveBeenCalledWith('dsh/sessionHistory', {
      threadId: 'thread-1', beforeSeq: 5, maxMessages: 20,
    })
  })

  it('closes only the approval that a resolved message names, also when a newer one still waits', () => {
    const request = (requestHandle: string) => ({
      method: 'item/commandExecution/requestApproval', params: { turnId: 'turn', requestHandle, command: requestHandle },
    })
    const resolved = (requestHandle?: string) => ({ method: 'serverRequest/resolved', params: { requestHandle } })
    const after = (...frames: Array<{ method: string; params: unknown }>) => {
      const state = [request('older'), request('newer'), ...frames]
        .reduce(reduceCodexTimelineFrame, createCodexTimelineState({ id: 'thread', turns: [] })!)
      return [state.approval?.requestHandle, ...codexItemsToChat(state.items).map(row => row.kind === 'approval' && row.outcome)]
    }
    expect(after()).toEqual(['newer', undefined, undefined])
    expect(after(resolved('older'))).toEqual(['newer', 'unavailable', undefined])
    expect(after(resolved('newer'))).toEqual([undefined, undefined, 'unavailable'])
    expect(after(resolved('newer'), resolved('older'))).toEqual([undefined, 'unavailable', 'unavailable'])
    expect(after(resolved('unknown'))).toEqual(['newer', undefined, undefined])
    // Older Hosts send no handle.
    expect(after(resolved())).toEqual([undefined, undefined, 'unavailable'])
  })

  it('derives the mobile permission preset from App Server settings', () => {
    expect(codexPermissionPresetFromResponse({
      approvalPolicy: 'never',
      sandbox: { type: 'dangerFullAccess' },
    })).toBe('danger-full-access')
    expect(codexPermissionPresetFromResponse({
      threadSettings: {
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace/project'], networkAccess: false },
      },
    })).toBe('workspace-write')
    expect(codexPermissionPresetFromResponse({
      approvalPolicy: 'never',
      sandbox: { type: 'workspaceWrite', writableRoots: ['/workspace/project'], networkAccess: false },
    })).toBeUndefined()
  })
})
