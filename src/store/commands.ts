import type { Database } from "./database.js";

export interface CommandStart {
  readonly attemptId: string;
  readonly role: string;
  readonly step: string;
  readonly at: string;
}

export interface StartedProcess {
  readonly pid: number;
  readonly startTime: string;
  readonly bootId: string;
}

/** A row is committed before its process starts, so a crash in between still leaves the attempt id to search for. */
export class CommandStore {
  constructor(private readonly db: Database) {}

  begin(command: CommandStart): number {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO commands (attempt_id, role, step, created_at) VALUES (?, ?, ?, ?)")
      .run(command.attemptId, command.role, command.step, command.at);
    return Number(lastInsertRowid);
  }

  started(id: number, process: StartedProcess): void {
    this.db
      .prepare("UPDATE commands SET pid = ?, start_time = ?, boot_id = ? WHERE id = ?")
      .run(process.pid, process.startTime, process.bootId, id);
  }

  /** Every process of these attempts was confirmed gone. */
  cleared(attemptId: string, at: string): void {
    this.db
      .prepare("UPDATE commands SET cleared_at = ? WHERE attempt_id = ? AND cleared_at IS NULL")
      .run(at, attemptId);
  }

  attemptsToClear(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT attempt_id FROM commands WHERE cleared_at IS NULL").all();
    return rows.map((row) => String(row["attempt_id"]));
  }

  hasRun(attemptId: string, role: string): boolean {
    return this.db.prepare("SELECT 1 FROM commands WHERE attempt_id = ? AND role = ?").get(attemptId, role) !== undefined;
  }
}
