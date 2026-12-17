export const STOP_EXIT_CODES = {
  completed: 0,
  window_closed: 0,
  budget_exhausted: 0,
  operator_stop: 0,
  preflight_failed: 2,
  circuit_open: 3,
  crash_loop: 3,
  fatal: 4,
} as const;

export type StopReason = keyof typeof STOP_EXIT_CODES;

/** The night's work is over, so the next start begins a new run instead of resuming this one. */
export const endsNight = (reason: StopReason): boolean =>
  reason === "completed" || reason === "window_closed" || reason === "budget_exhausted";

/** A broken invariant. It stops the crew and is never turned into a job result. */
export class FatalError extends Error {
  override readonly name = "FatalError";
}
