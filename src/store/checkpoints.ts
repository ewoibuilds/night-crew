import type { JobStep } from "../domain/steps.js";
import type { Database } from "./database.js";

export interface SavedCheckpoint {
  readonly jobKey: string;
  readonly step: JobStep;
  readonly nextStep: string;
  readonly workflowHash: string;
  readonly body: string;
}

/** Keeps the latest checkpoint of each job. */
export class CheckpointStore {
  constructor(private readonly db: Database) {}

  save({ jobKey, step, nextStep, workflowHash, body }: SavedCheckpoint): void {
    this.db
      .prepare("INSERT OR REPLACE INTO checkpoints (job_key, step, next_step, workflow_hash, body) VALUES (?, ?, ?, ?, ?)")
      .run(jobKey, step, nextStep, workflowHash, body);
  }

  latest(jobKey: string): SavedCheckpoint | undefined {
    const row = this.db.prepare("SELECT * FROM checkpoints WHERE job_key = ?").get(jobKey);
    if (row === undefined) return undefined;
    return {
      jobKey: String(row["job_key"]),
      step: String(row["step"]) as JobStep,
      nextStep: String(row["next_step"]),
      workflowHash: String(row["workflow_hash"]),
      body: String(row["body"]),
    };
  }

  clear(jobKey: string): void {
    this.db.prepare("DELETE FROM checkpoints WHERE job_key = ?").run(jobKey);
  }
}
