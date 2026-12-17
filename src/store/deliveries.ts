import { randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { STEP_ROLES, type CrewRole, type JobStep } from "../domain/steps.js";
import type { Database } from "./database.js";

export interface Delivery {
  readonly id: string;
  readonly jobKey: string;
  readonly sequence: number;
  readonly step: JobStep;
  readonly sender: CrewRole;
  readonly receiver: CrewRole;
  readonly createdAt: string;
  /** The step's checkpoint is committed, so the message may be acknowledged. */
  readonly done: boolean;
}

function toDelivery(row: Record<string, SQLOutputValue>): Delivery {
  return {
    id: String(row["delivery_id"]),
    jobKey: String(row["job_key"]),
    sequence: Number(row["sequence"]),
    step: String(row["step"]) as JobStep,
    sender: String(row["sender"]) as CrewRole,
    receiver: String(row["receiver"]) as CrewRole,
    createdAt: String(row["created_at"]),
    done: row["done_at"] !== null,
  };
}

/** Every field Omega fingerprints is fixed here first, so sending a message again is recognised as the same one. */
export class DeliveryStore {
  constructor(private readonly db: Database) {}

  /** Returns the step's open message, and creates it when there is none. */
  ensure(jobKey: string, step: JobStep, sender: CrewRole, at: string): Delivery {
    const open = this.current(jobKey);
    if (open?.step === step) return open;
    if (open !== undefined) this.finish(open.id, at);
    this.db
      .prepare(
        `INSERT INTO deliveries (delivery_id, job_key, sequence, step, sender, receiver, created_at)
         VALUES (?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM deliveries WHERE job_key = ?), ?, ?, ?, ?)`,
      )
      .run(`ncd-${randomUUID()}`, jobKey, jobKey, step, sender, STEP_ROLES[step], at);
    const created = this.current(jobKey);
    if (created === undefined) throw new Error("The message was not saved.");
    return created;
  }

  current(jobKey: string): Delivery | undefined {
    const row = this.db
      .prepare("SELECT * FROM deliveries WHERE job_key = ? AND done_at IS NULL ORDER BY sequence DESC LIMIT 1")
      .get(jobKey);
    return row === undefined ? undefined : toDelivery(row);
  }

  finish(id: string, at: string): void {
    this.db.prepare("UPDATE deliveries SET done_at = ? WHERE delivery_id = ? AND done_at IS NULL").run(at, id);
  }

  finishAll(jobKey: string, at: string): void {
    this.db.prepare("UPDATE deliveries SET done_at = ? WHERE job_key = ? AND done_at IS NULL").run(at, jobKey);
  }

  toAcknowledge(): Delivery[] {
    const rows = this.db
      .prepare("SELECT * FROM deliveries WHERE done_at IS NOT NULL AND acked_at IS NULL ORDER BY job_key, sequence")
      .all();
    return rows.map(toDelivery);
  }

  acknowledged(id: string, at: string): void {
    this.db.prepare("UPDATE deliveries SET acked_at = ? WHERE delivery_id = ?").run(at, id);
  }

  ofJob(jobKey: string): Delivery[] {
    return this.db.prepare("SELECT * FROM deliveries WHERE job_key = ? ORDER BY sequence").all(jobKey).map(toDelivery);
  }
}
