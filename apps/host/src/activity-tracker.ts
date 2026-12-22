import { setTimeout as delay } from "node:timers/promises";

export interface BusyDetail {
  active_turns: number;
  pending_approvals: number;
  active_uploads: number;
  active_downloads: number;
  active_terminals: number;
}

type Kind = keyof BusyDetail;

export class ActivityTracker {
  private readonly counts: BusyDetail = {
    active_turns: 0, pending_approvals: 0, active_uploads: 0, active_downloads: 0, active_terminals: 0,
  };
  private drainingForUpdate = false;

  constructor(private readonly extra?: () => Partial<BusyDetail>) {}

  get draining() { return this.drainingForUpdate; }

  // Admission and increment must be synchronous so drain cannot slip between them.
  begin(kind: Kind): () => void {
    if (this.draining) throw new Error("Remote host is draining for update");
    return this.track(kind);
  }

  // A task that was already admitted may still create work (e.g. an approval).
  track(kind: Kind): () => void {
    this.counts[kind]++;
    let active = true;
    return () => {
      if (active) this.counts[kind]--;
      active = false;
    };
  }

  snapshot() {
    const detail = { ...this.counts };
    const extra = this.extra?.();
    for (const kind of Object.keys(detail) as Kind[]) detail[kind] += extra?.[kind] ?? 0;
    const total = Object.values(detail).reduce((a, b) => a + b, 0);
    return {
      busy_detail: detail,
      active_tasks: total,
      can_update: total === 0,
      update_state: this.draining ? "draining" : "idle",
    };
  }

  async drain(timeoutMs = 0, signal?: AbortSignal) {
    this.drainingForUpdate = true;
    const deadline = performance.now() + timeoutMs;
    // Poll the backend counters too. Existing turns may finish outside the IPC event loop.
    for (;;) {
      const current = this.snapshot();
      const remaining = deadline - performance.now();
      if (current.can_update || remaining <= 0 || !this.draining) return current;
      await delay(Math.min(remaining, 50), undefined, { signal });
    }
  }

  resume() { this.drainingForUpdate = false; }
}
