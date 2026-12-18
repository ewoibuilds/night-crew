import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface NightToResume {
  /** True when a start would continue a night that nothing but a crash or a reboot interrupted. */
  readonly resume: boolean;
  readonly why: string;
}

/** These stops need a person before the night goes on, so a reboot never starts it again. */
const NEEDS_A_PERSON = new Set(["operator_stop", "circuit_open", "crash_loop", "fatal"]);

/**
 * Reads the crew's database without writing to it and says whether a reboot should start the crew. Only a night that
 * is not finished, and whose last start crashed, was killed or failed its preflight, is continued.
 */
export function nightToResume(databaseFile: string): NightToResume {
  if (!existsSync(databaseFile)) return { resume: false, why: "No night has started yet." };
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const run = db.prepare("SELECT run_id FROM runs WHERE finished_at IS NULL ORDER BY started_at DESC LIMIT 1").get();
    if (run === undefined) return { resume: false, why: "The last night is finished." };
    const runId = String(run["run_id"]);
    const start = db.prepare("SELECT ended_at, stop_reason FROM starts WHERE run_id = ? ORDER BY start_id DESC LIMIT 1").get(runId);
    const reason = typeof start?.["stop_reason"] === "string" ? start["stop_reason"] : null;
    if (start === undefined || start["ended_at"] === null) return { resume: true, why: `Night ${runId} was interrupted by a crash, a kill or a reboot.` };
    if (reason !== null && NEEDS_A_PERSON.has(reason)) return { resume: false, why: `Night ${runId} stopped with ${reason}, which needs a person.` };
    return { resume: true, why: `Night ${runId} is not finished: its last start stopped with ${reason ?? "no reason"}.` };
  } finally {
    db.close();
  }
}
