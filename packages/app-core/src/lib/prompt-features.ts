/** Only capabilities from the current authenticated Host can authorize these options. */
export function promptFeatures(connection: { capabilities?(): readonly string[] }, backend = 'harness') {
  const caps = connection.capabilities?.() ?? []
  const codex = backend === 'codex'
  const harness = backend === 'harness'
  const receipts = !harness && caps.includes('ofa.prompt.receipts.v1')
  return {
    writable: !harness || !caps.includes('ofa.harness.read-only.v1'),
    fullAccess: harness ? !caps.includes('ofa.harness.read-only.v1')
      : caps.includes(codex ? 'ofa.codex.full-access.v1' : 'ofa.acp.auto-approve.v1'),
    steer: codex && (caps.includes('ofa.codex.steer.v1') || !receipts),
    receipts,
  }
}
