export const STOP_EXIT_CODES = {
  window_closed: 0,
  operator_stop: 0,
  preflight_failed: 2,
  // No longer asked: the circuit cools down (`circuit.cooldown`). Kept so that a night an older crew closed reads right.
  circuit_open: 3,
  crash_loop: 3,
  fatal: 4,
  // A job stopped moving. systemd restarts the crew on this code, and the restart resumes from the last checkpoint.
  stalled: 5,
} as const;

export type StopReason = keyof typeof STOP_EXIT_CODES;

/** The night's work is over, so the next start begins a new run instead of resuming this one. Only the window ends it. */
export const endsNight = (reason: StopReason): boolean => reason === "window_closed";

/** A broken invariant. It stops the crew and is never turned into a job result. */
export class FatalError extends Error {
  override readonly name: string = "FatalError";
}
