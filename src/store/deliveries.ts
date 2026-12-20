import { randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { STEP_ROLES, type CrewRole, type CrewStep } from "../domain/steps.js";
import type { Database } from "./database.js";

export interface Delivery {
  readonly id: string;
  /** A job key, or the night for the steps before there are jobs. */
  readonly thread: string;
  readonly sequence: number;
  readonly step: CrewStep;
  readonly sender: CrewRole;
  readonly receiver: CrewRole;
  readonly createdAt: string;
}

function toDelivery(row: Record<string, SQLOutputValue>): Delivery {
  return {
    id: String(row["delivery_id"]),
    thread: String(row["thread"]),
    sequence: Number(row["sequence"]),
    step: String(row["step"]) as CrewStep,
    sender: String(row["sender"]) as CrewRole,
    receiver: String(row["receiver"]) as CrewRole,
    createdAt: String(row["created_at"]),
  };
}

/** Every field Omega fingerprints is fixed here first, so sending a message again is recognised as the same one. */
export class DeliveryStore {
  constructor(private readonly db: Database) {}

  /** Returns the step's open message, and creates it when there is none. `onCreated` hears only a new one. */
  ensure(thread: string, step: CrewStep, sender: CrewRole, at: string, onCreated?: (delivery: Delivery) => void): Delivery {
    const open = this.current(thread);
    if (open?.step === step) return open;
    this.finish(thread, at);
    this.db
      .prepare(
        `INSERT INTO deliveries (delivery_id, thread, sequence, step, sender, receiver, created_at)
         VALUES (?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM deliveries WHERE thread = ?), ?, ?, ?, ?)`,
      )
      .run(`ncd-${randomUUID()}`, thread, thread, step, sender, STEP_ROLES[step], at);
    const created = this.current(thread);
    if (created === undefined) throw new Error("The message was not saved.");
    onCreated?.(created);
    return created;
  }

  current(thread: string): Delivery | undefined {
    const row = this.db
      .prepare("SELECT * FROM deliveries WHERE thread = ? AND done_at IS NULL ORDER BY sequence DESC LIMIT 1")
      .get(thread);
    return row === undefined ? undefined : toDelivery(row);
  }

  /** The work is committed, so its message may be acknowledged. */
  finish(thread: string, at: string): void {
    this.db.prepare("UPDATE deliveries SET done_at = ? WHERE thread = ? AND done_at IS NULL").run(at, thread);
  }

  isDone(thread: string, step: CrewStep): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM deliveries WHERE thread = ? AND step = ? AND done_at IS NOT NULL")
      .get(thread, step);
    return row !== undefined;
  }

  startedAt(thread: string): string | undefined {
    const row = this.db.prepare("SELECT created_at FROM deliveries WHERE thread = ? ORDER BY sequence LIMIT 1").get(thread);
    return row === undefined ? undefined : String(row["created_at"]);
  }

  openOnes(): Delivery[] {
    return this.db.prepare("SELECT * FROM deliveries WHERE done_at IS NULL ORDER BY thread, sequence").all().map(toDelivery);
  }

  toAcknowledge(): Delivery[] {
    const rows = this.db
      .prepare("SELECT * FROM deliveries WHERE done_at IS NOT NULL AND acked_at IS NULL ORDER BY thread, sequence")
      .all();
    return rows.map(toDelivery);
  }

  acknowledged(id: string, at: string): void {
    this.db.prepare("UPDATE deliveries SET acked_at = ? WHERE delivery_id = ?").run(at, id);
  }
}
