import type { Database } from "./database.js";

/** A stretch of a night in which the model could not be reached. `endedAt` is null while it lasts. */
export interface ModelOutage {
  readonly startedAt: string;
  readonly endedAt: string | null;
  /** Probes during the outage that still found the model out. 0 when the first probe after it began answered. */
  readonly failedProbes: number;
}

/** The outages of the model, per run, so a restart of the same night still waits for the model. */
export class ModelOutages {
  constructor(private readonly db: Database) {}

  /** The outage that lasts now, if any. */
  current(runId: string): ModelOutage | undefined {
    const row = this.db
      .prepare("SELECT started_at, failed_probes FROM model_outages WHERE run_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1")
      .get(runId);
    return row === undefined ? undefined : { startedAt: String(row["started_at"]), endedAt: null, failedProbes: Number(row["failed_probes"]) };
  }

  /** Counts a probe that found the model still out, in the outage that lasts. */
  noteFailedProbe(runId: string): void {
    this.db.prepare("UPDATE model_outages SET failed_probes = failed_probes + 1 WHERE run_id = ? AND ended_at IS NULL").run(runId);
  }

  /** Starts an outage unless one lasts already. Returns the new one, or undefined when one lasted. */
  begin(runId: string, at: string): ModelOutage | undefined {
    if (this.current(runId) !== undefined) return undefined;
    this.db.prepare("INSERT INTO model_outages (run_id, started_at) VALUES (?, ?)").run(runId, at);
    return { startedAt: at, endedAt: null, failedProbes: 0 };
  }

  /** Ends the outage that lasts, and returns it, or undefined when none lasted. */
  end(runId: string, at: string): ModelOutage | undefined {
    const open = this.current(runId);
    if (open === undefined) return undefined;
    this.db.prepare("UPDATE model_outages SET ended_at = ? WHERE run_id = ? AND started_at = ?").run(at, runId, open.startedAt);
    return { ...open, endedAt: at };
  }

  ofRun(runId: string): ModelOutage[] {
    return this.db
      .prepare("SELECT started_at, ended_at, failed_probes FROM model_outages WHERE run_id = ? ORDER BY started_at")
      .all(runId)
      .map((row) => ({
        startedAt: String(row["started_at"]),
        endedAt: typeof row["ended_at"] === "string" ? row["ended_at"] : null,
        failedProbes: Number(row["failed_probes"]),
      }));
  }
}
