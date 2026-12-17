import type { CrewRole } from "../domain/steps.js";
import type { Database } from "./database.js";

export interface CrewEvent {
  readonly time: string;
  readonly monoMs: number;
  readonly runId: string;
  readonly jobId?: string;
  readonly agent: CrewRole;
  readonly event: string;
  readonly result: string;
  readonly critical?: boolean;
  readonly data?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface PendingEvent {
  readonly id: number;
  readonly event: CrewEvent;
}

/** Events are saved with the change they describe, and reach the log file afterwards. */
export class Outbox {
  constructor(private readonly db: Database) {}

  add(event: CrewEvent): void {
    this.db.prepare("INSERT INTO outbox (body) VALUES (?)").run(JSON.stringify(event));
  }

  pending(): PendingEvent[] {
    const rows = this.db.prepare("SELECT id, body FROM outbox WHERE written = 0 ORDER BY id").all();
    return rows.map((row) => ({ id: Number(row["id"]), event: JSON.parse(String(row["body"])) as CrewEvent }));
  }

  markWritten(id: number): void {
    this.db.prepare("UPDATE outbox SET written = 1 WHERE id = ?").run(id);
  }
}
