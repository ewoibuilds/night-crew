import type { Finding, FindingSource } from "../domain/findings.js";
import type { Database } from "./database.js";

export class FindingStore {
  constructor(private readonly db: Database) {}

  add(attemptId: string, finding: Finding): void {
    this.db
      .prepare("INSERT INTO findings (attempt_id, source, text) VALUES (?, ?, ?)")
      .run(attemptId, finding.source, finding.text);
  }

  ofAttempt(attemptId: string): Finding[] {
    const rows = this.db.prepare("SELECT source, text FROM findings WHERE attempt_id = ? ORDER BY id").all(attemptId);
    return rows.map((row) => ({ source: String(row["source"]) as FindingSource, text: String(row["text"]) }));
  }
}
