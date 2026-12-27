import { setImmediate as nextRound } from 'node:timers/promises'

/** For so long one piece of work may keep everything else waiting. */
const SLICE_MS = 12

/** Long work that can be interrupted after every step. */
export type Steps<T> = Generator<undefined, T, undefined>

/** Does all steps in one go. */
export function atOnce<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
  }
}

/**
 * Does work in short slices. In between the event loop serves sockets, timers and the probe of the Windows
 * service, which ends an engine that does not answer. Node.js calls this partitioning ("Don't block the event
 * loop"). Several pieces of the same work share their slices.
 */
export function slices(): <T>(steps: Steps<T>) => Promise<T> {
  let until = performance.now() + SLICE_MS
  return async steps => {
    for (;;) {
      const step = steps.next()
      if (performance.now() >= until) {
        await nextRound()
        until = performance.now() + SLICE_MS
      }
      if (step.done) return step.value
    }
  }
}

export const inSlices = <T>(steps: Steps<T>): Promise<T> => slices()(steps)
