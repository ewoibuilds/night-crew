import type { Database } from "./database.js";

export interface ReviewKey {
  readonly sha: string;
  readonly model: string;
  readonly promptVersion: string;
}

export interface ReviewVerdict {
  readonly approved: boolean;
  readonly reason: string;
}

export class ReviewStore {
  constructor(private readonly db: Database) {}

  find(key: ReviewKey): ReviewVerdict | undefined {
    const row = this.db
      .prepare("SELECT approved, reason FROM reviews WHERE sha = ? AND model = ? AND prompt_version = ?")
      .get(key.sha, key.model, key.promptVersion);
    return row === undefined ? undefined : { approved: row["approved"] === 1, reason: String(row["reason"]) };
  }

  save(key: ReviewKey, verdict: ReviewVerdict): void {
    this.db
      .prepare("INSERT OR REPLACE INTO reviews (sha, model, prompt_version, approved, reason) VALUES (?, ?, ?, ?, ?)")
      .run(key.sha, key.model, key.promptVersion, verdict.approved ? 1 : 0, verdict.reason);
  }
}
