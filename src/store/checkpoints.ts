import type { SQLOutputValue } from "node:sqlite";
import type { JobStep } from "../domain/steps.js";
import type { Database } from "./database.js";

export interface SavedCheckpoint {
  readonly jobKey: string;
  readonly step: JobStep;
  readonly nextStep: string;
  readonly workflowHash: string;
  readonly body: string;
}

function toCheckpoint(row: Record<string, SQLOutputValue>): SavedCheckpoint {
  return {
    jobKey: String(row["job_key"]),
    step: String(row["step"]) as JobStep,
    nextStep: String(row["next_step"]),
    workflowHash: String(row["workflow_hash"]),
    body: String(row["body"]),
  };
}

/** Keeps the latest checkpoint after each step, so a changed candidate can go back to its Fixer step. */
export class CheckpointStore {
  constructor(private readonly db: Database) {}

  save(checkpoint: SavedCheckpoint): void {
    this.db
      .prepare(
        `INSERT INTO checkpoints (job_key, step, sequence, next_step, workflow_hash, body)
         VALUES (?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM checkpoints WHERE job_key = ?), ?, ?, ?)
         ON CONFLICT (job_key, step) DO UPDATE SET
           sequence = excluded.sequence, next_step = excluded.next_step,
           workflow_hash = excluded.workflow_hash, body = excluded.body`,
      )
      .run(
        checkpoint.jobKey,
        checkpoint.step,
        checkpoint.jobKey,
        checkpoint.nextStep,
        checkpoint.workflowHash,
        checkpoint.body,
      );
  }

  latest(jobKey: string): SavedCheckpoint | undefined {
    const row = this.db.prepare("SELECT * FROM checkpoints WHERE job_key = ? ORDER BY sequence DESC LIMIT 1").get(jobKey);
    return row === undefined ? undefined : toCheckpoint(row);
  }

  after(jobKey: string, step: JobStep): SavedCheckpoint | undefined {
    const row = this.db.prepare("SELECT * FROM checkpoints WHERE job_key = ? AND step = ?").get(jobKey, step);
    return row === undefined ? undefined : toCheckpoint(row);
  }

  clear(jobKey: string): void {
    this.db.prepare("DELETE FROM checkpoints WHERE job_key = ?").run(jobKey);
  }
}
