import type { SQLOutputValue } from "node:sqlite";
import type { Database } from "./database.js";

/** At most two candidates per job: the second starts from the first one's base, after the first one failed. */
export const MAX_ATTEMPTS = 2;

/**
 * `ready` has a worktree and no Fixer yet. `stopped` only marks an attempt whose job was parked because Tirion's budget
 * cap held the night's Fixer runs: it counts as a Fixer run, never as a used attempt. `discarded` marks an attempt the
 * model never answered: it counts as neither, as if it had not started. Its row stays, so its number and branch name
 * are never used twice. Every other status is a used attempt, `killed` included: an attempt that a crash or any stop
 * of the crew interrupted.
 */
export type AttemptStatus = "ready" | "running" | "failed" | "killed" | "stopped" | "discarded";

/** An earlier step, a crash, a stop, Tirion's budget cap or an unreachable model already ended the attempt. */
export const isAttemptOver = (status: AttemptStatus): boolean =>
  status === "failed" || status === "killed" || status === "stopped" || status === "discarded";

/** The attempt is one of the job's `MAX_ATTEMPTS`. */
export const usesAnAttempt = (status: AttemptStatus): boolean => status !== "ready" && status !== "stopped" && status !== "discarded";

export interface Attempt {
  readonly id: string;
  readonly jobKey: string;
  readonly number: number;
  readonly worktree: string;
  readonly baseSha: string;
  readonly status: AttemptStatus;
  readonly detail: string;
  readonly diff: string | null;
}

export type NewAttempt = Pick<Attempt, "id" | "jobKey" | "number" | "worktree" | "baseSha">;

function toAttempt(row: Record<string, SQLOutputValue>): Attempt {
  return {
    id: String(row["attempt_id"]),
    jobKey: String(row["job_key"]),
    number: Number(row["number"]),
    worktree: String(row["worktree"]),
    baseSha: String(row["base_sha"]),
    status: String(row["status"]) as AttemptStatus,
    detail: String(row["detail"]),
    diff: typeof row["diff"] === "string" ? row["diff"] : null,
  };
}

export class AttemptStore {
  constructor(private readonly db: Database) {}

  add(attempt: NewAttempt, at: string): void {
    this.db
      .prepare(
        `INSERT INTO attempts (attempt_id, job_key, number, worktree, base_sha, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'ready', ?)`,
      )
      .run(attempt.id, attempt.jobKey, attempt.number, attempt.worktree, attempt.baseSha, at);
  }

  get(id: string): Attempt | undefined {
    const row = this.db.prepare("SELECT * FROM attempts WHERE attempt_id = ?").get(id);
    return row === undefined ? undefined : toAttempt(row);
  }

  ofJob(jobKey: string): Attempt[] {
    return this.db.prepare("SELECT * FROM attempts WHERE job_key = ? ORDER BY number").all(jobKey).map(toAttempt);
  }

  countSince(at: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS used FROM attempts WHERE created_at >= ? AND status NOT IN ('ready', 'discarded')").get(at);
    return Number(row?.["used"]);
  }

  setStatus(id: string, status: AttemptStatus, detail = ""): void {
    this.db.prepare("UPDATE attempts SET status = ?, detail = ? WHERE attempt_id = ?").run(status, detail, id);
  }

  keepDiff(id: string, diff: string): void {
    this.db.prepare("UPDATE attempts SET diff = ? WHERE attempt_id = ?").run(diff, id);
  }

  discard(id: string): void {
    this.db.prepare("DELETE FROM attempts WHERE attempt_id = ? AND status = 'ready'").run(id);
  }
}
