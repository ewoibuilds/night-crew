import type { SQLOutputValue } from "node:sqlite";
import type { Database } from "./database.js";

export const MAX_ATTEMPTS = 3;

/** `ready` has a worktree and no Fixer yet. Every other status counts as a used attempt. */
export type AttemptStatus = "ready" | "running" | "failed" | "killed";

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
    const row = this.db.prepare("SELECT COUNT(*) AS used FROM attempts WHERE created_at >= ? AND status <> 'ready'").get(at);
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
