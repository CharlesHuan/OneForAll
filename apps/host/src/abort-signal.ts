// AbortSignal.any was added after Node 20.0. Retain cancellation on early 20.x.
export function anySignal(signals: AbortSignal[]) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals)
  const controller = new AbortController()
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), {
      once: true, signal: controller.signal,
    })
  }
  return controller.signal
}
