import type { SQLOutputValue } from "node:sqlite";
import type { Database } from "./database.js";

/** A round is one scout, one plan and the jobs of that plan. A night is a series of rounds. */
export interface Round {
  readonly runId: string;
  readonly number: number;
  readonly startedAt: string;
  readonly endedAt: string | null;
  /** When the next round may start. Later than the end when the plan found nothing to do. */
  readonly nextAt: string | null;
}

const text = (value: SQLOutputValue | undefined): string | null => (typeof value === "string" ? value : null);

function toRound(row: Record<string, SQLOutputValue>): Round {
  return {
    runId: String(row["run_id"]),
    number: Number(row["number"]),
    startedAt: String(row["started_at"]),
    endedAt: text(row["ended_at"]),
    nextAt: text(row["next_at"]),
  };
}

/** Methods that write expect the caller to have opened a transaction. */
export class RoundStore {
  constructor(private readonly db: Database) {}

  latest(runId: string): Round | undefined {
    const row = this.db.prepare("SELECT * FROM rounds WHERE run_id = ? ORDER BY number DESC LIMIT 1").get(runId);
    return row === undefined ? undefined : toRound(row);
  }

  /** Starts the round after the latest one and returns it. */
  begin(runId: string, at: string): Round {
    const number = (this.latest(runId)?.number ?? 0) + 1;
    this.db.prepare("INSERT INTO rounds (run_id, number, started_at) VALUES (?, ?, ?)").run(runId, number, at);
    const round = this.latest(runId);
    if (round?.number !== number) throw new Error("The round was not saved.");
    return round;
  }

  end(runId: string, number: number, at: string, nextAt: string): void {
    this.db.prepare("UPDATE rounds SET ended_at = ?, next_at = ? WHERE run_id = ? AND number = ? AND ended_at IS NULL").run(at, nextAt, runId, number);
  }

  /** How many jobs left PLANNED since a time, to start or to be superseded. */
  jobsTaken(since: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS taken FROM transitions WHERE from_state = 'PLANNED' AND at >= ?").get(since);
    return Number(row?.["taken"]);
  }

  /** The jobs of the run that the merge switch held for a person. */
  mergesHeld(runId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS jobs FROM jobs WHERE planned_run = ? AND state = 'HELD_FOR_PERSON' AND held_by = 'switch'")
      .get(runId);
    return Number(row?.["jobs"] ?? 0);
  }

  /** The jobs of the whole run, by the state they are in now. */
  runJobCounts(runId: string): Record<string, number> {
    const rows = this.db.prepare("SELECT state, COUNT(*) AS jobs FROM jobs WHERE planned_run = ? GROUP BY state ORDER BY state").all(runId);
    return Object.fromEntries(rows.map((row) => [String(row["state"]), Number(row["jobs"])]));
  }

  /** The jobs this round planned, by the state they are in now. */
  jobCounts(runId: string, number: number): Record<string, number> {
    const rows = this.db
      .prepare("SELECT state, COUNT(*) AS jobs FROM jobs WHERE planned_run = ? AND planned_round = ? GROUP BY state ORDER BY state")
      .all(runId, number);
    return Object.fromEntries(rows.map((row) => [String(row["state"]), Number(row["jobs"])]));
  }
}
