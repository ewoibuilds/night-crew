import type { StopReason } from "../domain/stop-reasons.js";

export interface StopRequest {
  readonly reason: StopReason;
  readonly note: string;
}

/** `drain` lets the current step finish. `cancel` ends it, and only follows when a grace time runs out. */
export class StopControl {
  private readonly drainController = new AbortController();
  private readonly cancelController = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private first: StopRequest | undefined;

  get drain(): AbortSignal {
    return this.drainController.signal;
  }

  get cancel(): AbortSignal {
    return this.cancelController.signal;
  }

  /** The first request wins: it is the reason the crew stopped. */
  get request(): StopRequest | undefined {
    return this.first;
  }

  ask(request: StopRequest, graceMs?: number): void {
    this.first ??= request;
    this.drainController.abort(request.note);
    if (graceMs === undefined || this.timer !== undefined) return;
    this.timer = setTimeout(() => this.cancelController.abort(request.note), graceMs);
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}
