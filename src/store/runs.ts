import type { SQLOutputValue } from "node:sqlite";
import { endsNight, type StopReason } from "../domain/stop-reasons.js";
import { inTransaction, type Database } from "./database.js";

export interface Start {
  readonly id: number;
  readonly runId: string;
  readonly endedAt: string | null;
  readonly stopReason: StopReason | null;
  readonly checkpoints: number;
}

/** The process died, or stopped itself on an error it could not explain. A stop on request is not a crash. */
// A stall stop is a restart systemd makes, like a crash, so three in a row without a checkpoint are a crash loop too.
export const wasCrash = ({ endedAt, stopReason }: Start): boolean => endedAt === null || stopReason === "fatal" || stopReason === "stalled";

function toStart(row: Record<string, SQLOutputValue>): Start {
  return {
    id: Number(row["start_id"]),
    runId: String(row["run_id"]),
    endedAt: typeof row["ended_at"] === "string" ? row["ended_at"] : null,
    stopReason: typeof row["stop_reason"] === "string" ? (row["stop_reason"] as StopReason) : null,
    checkpoints: Number(row["checkpoints"]),
  };
}

/** An open run that a start finished instead of continuing it. */
export interface ClosedNight {
  readonly runId: string;
  /** The last stop, which finishes the night, or `window_closed` when the window passed while the crew was down. */
  readonly reason: StopReason;
  readonly windowEnd: string;
}

/** The run a start continues, if any, and the open run it closed instead. */
export interface NightChoice {
  readonly continued: string | undefined;
  readonly closed: ClosedNight | undefined;
}

export const windowEndOf = (startedAt: string, windowMs: number): number => Date.parse(startedAt) + windowMs;

/** A run is one night. It has one start for every time the process came up. */
export class RunStore {
  constructor(private readonly db: Database) {}

  unfinished(): string | undefined {
    const row = this.db.prepare("SELECT run_id FROM runs WHERE finished_at IS NULL ORDER BY started_at DESC LIMIT 1").get();
    return row === undefined ? undefined : String(row["run_id"]);
  }

  /**
   * The open run, if this start may continue it. A run whose last stop finishes the night (see `endsNight`), left open by
   * an older crew, is finished at that stop. A run whose window has passed is finished now, as `window_closed`. Either
   * way the start opens a new run.
   */
  chooseNight(now: Date, windowMs: number): NightChoice {
    const runId = this.unfinished();
    if (runId === undefined) return { continued: undefined, closed: undefined };
    const windowEnd = windowEndOf(this.startedAt(runId), windowMs);
    const last = this.lastStart(runId);
    const endedAt = last?.endedAt ?? null;
    const stop = endedAt === null ? null : (last?.stopReason ?? null);
    if (endedAt !== null && stop !== null && endsNight(stop)) {
      this.finish(runId, endedAt);
      return { continued: undefined, closed: { runId, reason: stop, windowEnd: new Date(windowEnd).toISOString() } };
    }
    if (windowEnd > now.getTime()) return { continued: runId, closed: undefined };
    this.finish(runId, now.toISOString());
    return { continued: undefined, closed: { runId, reason: "window_closed", windowEnd: new Date(windowEnd).toISOString() } };
  }

  lastStart(runId: string): Start | undefined {
    const row = this.db.prepare("SELECT * FROM starts WHERE run_id = ? ORDER BY start_id DESC LIMIT 1").get(runId);
    return row === undefined ? undefined : toStart(row);
  }

  private finish(runId: string, at: string): void {
    this.db.prepare("UPDATE runs SET finished_at = ? WHERE run_id = ? AND finished_at IS NULL").run(at, runId);
  }

  startedAt(runId: string): string {
    return String(this.db.prepare("SELECT started_at FROM runs WHERE run_id = ?").get(runId)?.["started_at"]);
  }

  begin(runId: string, pid: number, at: string): Start {
    return inTransaction(this.db, () => {
      this.db.prepare("INSERT OR IGNORE INTO runs (run_id, started_at) VALUES (?, ?)").run(runId, at);
      this.db.prepare("INSERT INTO starts (run_id, pid, started_at) VALUES (?, ?, ?)").run(runId, pid, at);
      const [start] = this.recent(1);
      if (start === undefined) throw new Error("The start was not saved.");
      return start;
    });
  }

  /** Newest first. */
  recent(count: number): Start[] {
    return this.db.prepare("SELECT * FROM starts ORDER BY start_id DESC LIMIT ?").all(count).map(toStart);
  }

  countCheckpoint(startId: number): void {
    this.db.prepare("UPDATE starts SET checkpoints = checkpoints + 1 WHERE start_id = ?").run(startId);
  }

  end(start: Pick<Start, "id" | "runId">, reason: StopReason, at: string): void {
    inTransaction(this.db, () => {
      this.db.prepare("UPDATE starts SET ended_at = ?, stop_reason = ? WHERE start_id = ?").run(at, reason, start.id);
      if (endsNight(reason)) this.finish(start.runId, at);
    });
  }
}
