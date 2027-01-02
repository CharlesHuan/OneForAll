// A PC for tests of both sides together: the real Host, and the connections of real phones to it.
// Only CodeX itself, the network and the encryption are scripted.
import { CodexRemoteClient, RemoteClientCore, RemoteTypertGateway } from '@dsh-remote/client-core'
import { CodexWorkspaceBridge } from '../../../../apps/host/src/codex-workspace-bridge.ts'
import { ConnectionController } from '../../../../apps/host/src/connection-controller.ts'
import { HarnessRemoteBridge } from '../../../../apps/host/src/harness-remote-bridge.ts'
import { PromptReceipts } from '../../../../apps/host/src/prompt-receipts.ts'
import { RpcRouter } from '../../../../apps/host/src/rpc-router.ts'
import { RpcError } from '../../../../apps/host/src/safe-error.ts'
import { TerminalPolicy } from '../../../../apps/host/src/terminal-policy.ts'
import {
  CODEX_INTERACTIONS_CAPABILITY, CODEX_TIMELINE_CAPABILITY, createEvent, decodeMessage, encodeMessage, MAX_SECURE_MESSAGE_BYTES,
} from '../../../../apps/host/src/vendor/protocol/index.ts'
import { codexFixture, image, png, text } from '../../../../apps/host/test/codex-fixture.mjs'
import { HarnessSessionTools } from '../../src/services/session-tools.ts'

export { image, png, text }

const CAPABILITIES = ['codex.appserver.v1', 'codex.appserver.transfer.v1', 'ofa.codex.steer.v1', 'ofa.prompt.receipts.v1']

/** Without `timeline`, or only without `interactions`, it is a Host of an earlier version, as far as a phone can tell. */
export async function createPc({ timeline = true, interactions = timeline, ...options } = {}) {
  // Unlike the numbers of prompts, their receipts survive a restart of the Host. Here they need no file.
  const receipts = Object.assign(new PromptReceipts('unused'), { restore: async () => {}, save: async () => {} })
  const links = new Set()
  let controller
  const pc = {
    timeline,
    replyDownloads: false,
    codex: undefined,
    /** What the PC has sent, as `[name, bytes]`. */
    sent: [],
    /** The next so many messages to a phone get lost together with the connection. */
    loseAfter: undefined,
    /** Called with every request of a phone before the Host takes it up. It can wait, and return a code to refuse it. */
    before: undefined,
    /** What the PC sends arrives in order, and not before this: the line is busy. */
    line: undefined,
    /** How many connections phones have made. */
    connections: 0,
    /** The Host program starts, for the second time with nothing but what CodeX has stored. */
    async start(turns = []) {
      const codex = await codexFixture({ ...options, turns })
      pc.codex = codex
      controller = new ConnectionController({ isTrusted: () => true }, (context, send) => {
        const peer = codex.domain.createPeer({ ...context, peerDeviceId: JSON.stringify([context.peerDeviceId, context.peerIdentityKey]) },
          (event, data) => send(createEvent(event, data)))
        peer.receipts = receipts.forPeer(context.peerDeviceId)
        const capabilities = () => [...CAPABILITIES, ...pc.timeline ? [CODEX_TIMELINE_CAPABILITY] : [], ...interactions ? [CODEX_INTERACTIONS_CAPABILITY] : [],
          ...pc.replyDownloads ? ['ofa.codex.reply-download.v1'] : []]
        const files = new HarnessRemoteBridge((event, data) => send(createEvent(event, data)), new TerminalPolicy(false, context.peerDeviceId, new Map()),
          new CodexWorkspaceBridge(id => codex.domain.resolveThreadWorkspace(context.connectionId, id), () => false, undefined, undefined,
            pc.replyDownloads ? id => codex.domain.resolveThreadRollout(context.connectionId, id) : undefined), '/none')
        const router = new RpcRouter(undefined, undefined, undefined, files, capabilities, peer, ...Array(10), peer.receipts)
        const invoke = router.invoke.bind(router)
        router.invoke = async (method, params) => {
          const refused = await pc.before?.(method, params)
          if (refused !== undefined) throw new RpcError(refused, 'The request was refused.')
          return invoke(method, params)
        }
        return router
      })
    },
    async restart() {
      const { turns } = pc.codex
      await pc.stop()
      if (turns.at(-1)?.status === 'inProgress') turns.at(-1).status = 'interrupted'
      await pc.start(turns)
    },
    async stop() {
      await pc.disconnect()
      await pc.codex.close()
    },
    /** All connections break, and both sides notice it. */
    async disconnect() {
      await Promise.all([...links].map(link => link.lose()))
    },
    /** One authenticated connection. Messages arrive in order, and never in the call that has sent them. */
    async dial(deviceId = 'phone') {
      const connectionId = `connection-${++pc.connections}`
      const received = new Set()
      const closed = new Set()
      let toHost
      let down = Promise.resolve()
      let up = Promise.resolve()
      const link = {
        open: true,
        async lose() {
          if (!link.open) return
          link.open = false
          links.delete(link)
          for (const handler of [...closed]) handler(new Error('The connection was lost.'))
          await controller.closeConnection(connectionId)
        },
      }
      links.add(link)
      await controller.accept({
        security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId, membershipId: 'member' },
        peerDeviceId: deviceId, peerIdentityKey: `key-${deviceId}`, mode: 'Relay',
        send(message) {
          const data = encodeMessage(message)
          if (data.byteLength > MAX_SECURE_MESSAGE_BYTES) return Promise.reject(Object.assign(new Error('Message too large'), { code: 'RESPONSE_TOO_LARGE' }))
          pc.sent.push([message.payload.data?.frame?.method ?? message.payload.event ?? message.type, data.byteLength])
          if (pc.loseAfter !== undefined && pc.loseAfter-- <= 0) {
            pc.loseAfter = undefined
            void link.lose()
          }
          return down = down.then(async () => {
            await pc.line
            if (link.open) for (const handler of [...received]) handler(data)
          })
        },
        onMessage(handler) { toHost = handler; return () => { toHost = undefined } },
        async close() { await link.lose() },
      })
      const core = new RemoteClientCore({
        async connect() {},
        send(data) {
          if (!link.open) return Promise.reject(new Error('Not connected.'))
          up = up.then(() => { if (link.open) toHost?.(decodeMessage(data)) })
          return Promise.resolve()
        },
        onMessage(handler) { received.add(handler); return () => received.delete(handler) },
        onClose(handler) { closed.add(handler); return () => closed.delete(handler) },
        getStats: () => ({ mode: 'Relay', connected: link.open }),
        async close() { if (link.open) { link.open = false; links.delete(link); await controller.closeConnection(connectionId) } },
      }, 35_000)
      await core.connect()
      return core
    },
  }
  await pc.start()
  return pc
}

/** In place of the phone's own connection class: `pc()` is the PC that it reaches. */
export const connectionTo = pc => class {
  async connect(...options) {
    await this.close()
    const core = await pc().dial()
    core.onClose(() => {
      if (this.core !== core) return
      this.core = undefined
      options[5]?.onClose?.({ retryable: true })
    })
    this.core = core
    this.codex = new CodexRemoteClient(core, true)
    this.known = (await core.rpc('harness.transport.describe', {})).capabilities
  }
  async close() { const { core } = this; this.core = undefined; await core?.close() }
  capabilities() { return this.core ? this.known : [] }
  rpc(...request) { return this.requireCore().rpc(...request) }
  async configureHistory(compact) { await this.requireCore().rpc('remote.history.configure', { compact }) }
  requireCore() { if (!this.core) throw new Error('Not connected.'); return this.core }
  requireCodex() { this.requireCore(); return this.codex }
  requireSessionTools() { return new HarnessSessionTools(new RemoteTypertGateway(this.requireCore()), this.known.includes('ofa.codex.reply-download.v1')) }
  proxy = { hostDescribe: async () => ({}), sessionList: async () => [], workspaceList: async () => ({ items: [], archivedSessionIds: [] }) }
  requireProxy() { return this.proxy }
  async checkHealth() {
    const { core } = this
    if (!core) return false
    const answered = await core.rpc('harness.transport.describe', {}, undefined, { timeoutMs: 5_000 }).then(() => true, () => false)
    return answered && this.core === core
  }
  async refreshBackends() {}
  async getNetworkDetails() {}
  getStats() { return { mode: 'Relay', connected: this.core !== undefined } }
  hasCodex() { return this.core !== undefined }
  hasAttentionInbox() { return false }
  hasCursor() { return false }
  hasAntigravity() { return false }
  hasPi() { return false }
  hasOpencode() { return false }
  hasClaude() { return false }
  hasHermes() { return false }
  hasKimi() { return false }
}
