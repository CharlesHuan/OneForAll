/** EVA is an agent client. DS-Bot's Host/plugin implementation is independent. */
export const EVA_CLIENT_FEATURES = Object.freeze({ dsBot: false })

export function supportsClientAttention(item: { mode?: string; backend?: string }): boolean {
  return EVA_CLIENT_FEATURES.dsBot || (item.mode !== 'bot' && item.backend !== 'ds-bot')
}

/** Retire the old local UI mode without changing any conversation or Host data. */
export function normalizeClientHostModes(value: unknown): Record<string, 'agent' | 'bot'> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).flatMap(([scope, mode]) =>
    mode === 'agent' || mode === 'bot' ? [[scope, EVA_CLIENT_FEATURES.dsBot ? mode : 'agent']] : []))
}
