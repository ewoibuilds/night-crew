export const STOP_EXIT_CODES = {
  window_closed: 0,
  operator_stop: 0,
  // SIGHUP: the terminal the crew ran in went away, such as a dropped SSH session. Nobody asked the night to end.
  hangup: 0,
  preflight_failed: 2,
  // No longer asked: the circuit cools down (`circuit.cooldown`). Kept so that a night an older crew closed reads right.
  circuit_open: 3,
  crash_loop: 3,
  fatal: 4,
  // A job stopped moving. systemd restarts the crew on this code, and the restart resumes from the last checkpoint.
  stalled: 5,
} as const;

export type StopReason = keyof typeof STOP_EXIT_CODES;

const FINISHES_THE_NIGHT: Readonly<Record<StopReason, boolean>> = {
  window_closed: true,
  operator_stop: true,
  crash_loop: true,
  fatal: true,
  circuit_open: true,
  hangup: false,
  stalled: false,
  preflight_failed: false,
};

/**
 * Whether the last stop of a start finishes its night. A finished night is never continued: the next start, by a person or
 * at boot, opens a new run with a full window. A night that is not finished is continued by the next start, with the
 * window it already had. `null` is a start with no stop recorded.
 *
 * | Last stop | Night | Why |
 * |---|---|---|
 * | `window_closed` | finished | The window is over. |
 * | `operator_stop` | finished | A person stopped the crew: the kill switch, `systemctl stop`, Ctrl+C, a shutdown (SIGTERM, SIGINT), a dry run. |
 * | `crash_loop` | finished | Needs a person; systemd does not restart it. |
 * | `fatal` | finished | Needs a person; systemd does not restart it. |
 * | `circuit_open` | finished | Needs a person (written only by an older crew). |
 * | `hangup` | continues | SIGHUP: the terminal went away. Nobody decided to end the night. |
 * | `stalled` | continues | systemd restarts the crew within the same night. |
 * | `preflight_failed` | continues | systemd restarts the crew within the same night. |
 * | none recorded | continues | The process ended without a clean stop: SIGKILL, power loss, an OOM kill. |
 */
export const endsNight = (reason: StopReason | null): boolean => reason !== null && FINISHES_THE_NIGHT[reason];

export const isStopReason = (value: unknown): value is StopReason => typeof value === "string" && Object.hasOwn(STOP_EXIT_CODES, value);

/** A broken invariant. It stops the crew and is never turned into a job result. */
export class FatalError extends Error {
  override readonly name: string = "FatalError";
}
