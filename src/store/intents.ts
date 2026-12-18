import type { SQLOutputValue } from "node:sqlite";
import { inTransaction, type Database } from "./database.js";

export type IntentKind = "push" | "open_pr" | "merge" | "update_branch";

export interface Intent {
  readonly id: number;
  readonly jobKey: string;
  readonly kind: IntentKind;
  readonly sha: string;
  readonly mainSha: string | null;
  readonly result: string | null;
}

function toIntent(row: Record<string, SQLOutputValue>): Intent {
  return {
    id: Number(row["id"]),
    jobKey: String(row["job_key"]),
    kind: String(row["kind"]) as IntentKind,
    sha: String(row["sha"]),
    mainSha: typeof row["main_sha"] === "string" ? row["main_sha"] : null,
    result: typeof row["result"] === "string" ? row["result"] : null,
  };
}

/** Intents and their results each commit on their own, around the call to the outside service. */
export class IntentStore {
  constructor(private readonly db: Database) {}

  find(jobKey: string, kind: IntentKind, sha: string): Intent | undefined {
    const row = this.db.prepare("SELECT * FROM intents WHERE job_key = ? AND kind = ? AND sha = ?").get(jobKey, kind, sha);
    return row === undefined ? undefined : toIntent(row);
  }

  ofJob(jobKey: string, kind: IntentKind): Intent[] {
    return this.db.prepare("SELECT * FROM intents WHERE job_key = ? AND kind = ? ORDER BY id").all(jobKey, kind).map(toIntent);
  }

  open(): Intent[] {
    return this.db.prepare("SELECT * FROM intents WHERE result IS NULL ORDER BY id").all().map(toIntent);
  }

  write(intent: Pick<Intent, "jobKey" | "kind" | "sha" | "mainSha">, at: string, alsoCommit: () => void): Intent {
    return inTransaction(this.db, () => {
      this.db
        .prepare("INSERT INTO intents (job_key, kind, sha, main_sha, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(intent.jobKey, intent.kind, intent.sha, intent.mainSha, at);
      alsoCommit();
      const written = this.find(intent.jobKey, intent.kind, intent.sha);
      if (written === undefined) throw new Error("The intent was not saved.");
      return written;
    });
  }

  resolve(id: number, result: string, at: string, alsoCommit: () => void): void {
    inTransaction(this.db, () => {
      this.db.prepare("UPDATE intents SET result = ?, resolved_at = ? WHERE id = ? AND result IS NULL").run(result, at, id);
      alsoCommit();
    });
  }
}
