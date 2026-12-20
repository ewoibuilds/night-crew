import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_LIMITS } from "../config/limits.js";
import { endsNight, isStopReason } from "../domain/stop-reasons.js";

export interface NightToResume {
  /** True when a start would continue a night that nothing but a crash or a reboot interrupted. */
  readonly resume: boolean;
  readonly why: string;
}

/**
 * Reads the crew's database without writing to it and says whether a reboot should start the crew. It follows the rule of
 * `endsNight`: a night whose last stop finishes it, such as a person's stop, is never started at boot, even when an older
 * crew left it open. A night whose window has passed is not started either: the next start closes it and opens a new
 * night, which a person starts. Only a night that crashed, was killed, hung up, stalled or failed its preflight goes on.
 */
export function nightToResume(databaseFile: string, now: Date = new Date(), windowMs: number = DEFAULT_LIMITS.nightWindowMs): NightToResume {
  if (!existsSync(databaseFile)) return { resume: false, why: "No night has started yet." };
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const run = db.prepare("SELECT run_id, started_at FROM runs WHERE finished_at IS NULL ORDER BY started_at DESC LIMIT 1").get();
    if (run === undefined) return { resume: false, why: "The last night is finished." };
    const runId = String(run["run_id"]);
    const start = db.prepare("SELECT ended_at, stop_reason FROM starts WHERE run_id = ? ORDER BY start_id DESC LIMIT 1").get(runId);
    const reason = typeof start?.["stop_reason"] === "string" ? start["stop_reason"] : null;
    const ended = start !== undefined && start["ended_at"] !== null;
    if (ended && isStopReason(reason) && endsNight(reason)) return { resume: false, why: `Night ${runId} stopped with ${reason}, which needs a person.` };
    const windowEnd = Date.parse(String(run["started_at"])) + windowMs;
    if (windowEnd <= now.getTime()) {
      return { resume: false, why: `Night ${runId} is not finished, but its window ended at ${new Date(windowEnd).toISOString()}; the next start opens a new night.` };
    }
    if (!ended) return { resume: true, why: `Night ${runId} was interrupted by a crash, a kill or a reboot.` };
    return { resume: true, why: `Night ${runId} is not finished: its last start stopped with ${reason ?? "no reason"}.` };
  } finally {
    db.close();
  }
}
