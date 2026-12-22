export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogSink {
  stage?(message: string): void
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

const levels: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']
const stages = ['connect.incoming', 'connect.rejected', 'connect.accepted', 'transport.selected',
  'secure.handshake', 'secure.ready', 'control.error'] as const
const stageCodes = ['AUTH_FAILED', 'IDENTITY_MISMATCH', 'PIN_REQUIRED', 'PIN_MISMATCH', 'FRAME_FAILED'] as const
const secretKey = /authorization|cookie|token|secret|password|passphrase|credential|apiKey|private|shared|ciphertext|payload|prompt|source|workspace|output|registrationCode|register[_-]?code|deviceCode/i

export class SafeLogger {
  constructor(private readonly sink: LogSink, private readonly threshold: LogLevel | (() => LogLevel) = 'info') {}

  debug(message: string, fields?: Record<string, unknown>): void { this.write('debug', message, fields) }
  info(message: string, fields?: Record<string, unknown>): void { this.write('info', message, fields) }
  warn(message: string, fields?: Record<string, unknown>): void { this.write('warn', message, fields) }
  error(message: string, fields?: Record<string, unknown>): void { this.write('error', message, fields) }

  // Separate from free-form backend logs, even when the normal threshold is error.
  stage(type: typeof stages[number], device: string, code?: typeof stageCodes[number], status?: number): void {
    if (!this.sink.stage || !stages.includes(type)) return
    const deviceId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(device) ? device.slice(0, 8) : undefined
    this.sink.stage(JSON.stringify({
      type, role: 'host', deviceId, code: code && stageCodes.includes(code) ? code : undefined,
      status: status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
    }))
  }

  private write(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    const threshold = typeof this.threshold === 'function' ? this.threshold() : this.threshold
    if (levels.indexOf(level) < levels.indexOf(threshold)) return
    const safeFields = fields === undefined ? '' : ` ${JSON.stringify(redact(fields))}`
    this.sink[level](`[eva-remote-host] ${message}${safeFields}`)
  }
}

function redact(value: unknown, key = ''): unknown {
  if (secretKey.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map(item => redact(item))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redact(child, childKey)]))
}
