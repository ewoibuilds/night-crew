import type { StopReason } from "../domain/stop-reasons.js";

export interface StopRequest {
  readonly reason: StopReason;
  readonly note: string;
  /** The problems of a failed preflight, each naming its check. */
  readonly problems?: readonly string[];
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

  /** The first request is the reason the crew stopped. Only a broken invariant replaces it. */
  get request(): StopRequest | undefined {
    return this.first;
  }

  ask(request: StopRequest, graceMs?: number): void {
    if (this.first === undefined || request.reason === "fatal") this.first = request;
    this.drainController.abort(request.note);
    if (graceMs === undefined || this.timer !== undefined) return;
    this.timer = setTimeout(() => this.cancelController.abort(request.note), graceMs);
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}
