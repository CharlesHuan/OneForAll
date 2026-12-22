export interface ZeroTierStatus {
  networkId: string
  hasPlanet: boolean
  hasMoon: boolean
  moonCount?: number
  moonIds?: string[]
  enabled: boolean
  state: 'off' | 'starting' | 'authorizing' | 'connecting' | 'online' | 'denied' | 'error'
  nodeId?: string
  address?: string
}

export interface ZeroTierModule {
  setNetworkId(value: string): Promise<ZeroTierStatus>
  importRoot(kind: 'planet' | 'moon'): Promise<ZeroTierStatus>
  removeRoot(kind: 'planet' | 'moon' | 'all' | `moon:${string}`): Promise<ZeroTierStatus>
  getStatus(): Promise<ZeroTierStatus>
  setEnabled(enabled: boolean): Promise<ZeroTierStatus>
}

export interface ZeroTierSnapshot {
  status?: ZeroTierStatus
  saving: boolean
  failed?: boolean
}

// Native code owns the node and the saved preference. Leaving the screen should
// stop status reads, never stop the node or replay a change to the switch.
export function monitorZeroTier(native: ZeroTierModule, publish: (snapshot: ZeroTierSnapshot) => void) {
  let active = false
  let saving = false
  let status: ZeroTierStatus | undefined
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function present(failed = false) {
    if (!active) return
    publish({ status, saving, failed })
    if (saving || (!failed && !status?.enabled)) return
    const delay = failed || status?.state === 'online' ? 5000 : 1500
    timer = setTimeout(() => void refresh(), delay)
  }

  async function refresh() {
    const revision = ++generation
    try {
      const next = await native.getStatus()
      if (revision !== generation) return
      status = next
      present()
    } catch {
      if (revision === generation) present(true)
    }
  }

  return {
    setActive(visible: boolean) {
      if (active === visible) return
      active = visible
      generation++
      clearTimeout(timer)
      if (active && !saving) void refresh()
    },
    async change(action: () => Promise<ZeroTierStatus>) {
      if (!active || saving || !status) return false
      generation++
      clearTimeout(timer)
      saving = true
      present()
      let failed = false
      try {
        status = await action()
      } catch {
        // A failed response need not imply the preference was unchanged.
        // Re-read it before accepting another command.
        failed = true
      } finally {
        saving = false
        present(failed)
      }
      return !failed
    },
  }
}
