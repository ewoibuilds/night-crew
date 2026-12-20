import type { Database } from "./database.js";

/**
 * Why the crew turned `state/HOLD_MERGES` on after a merge: `unread` when main's gate could not be read, `red` for a
 * complete reading that was not OK. Only an `unread` hold may be lifted by the crew, and only while the file still holds
 * exactly `text`.
 */
export interface MergeHold {
  readonly id: number;
  readonly runId: string;
  readonly kind: "unread" | "red";
  /** The file's text as the crew wrote it. */
  readonly text: string;
  readonly pr: number | null;
  readonly at: string;
  readonly releasedAt: string | null;
}

const toHold = (row: Record<string, unknown>): MergeHold => ({
  id: Number(row["id"]),
  runId: String(row["run_id"]),
  kind: row["kind"] === "unread" ? "unread" : "red",
  text: String(row["text"]),
  pr: typeof row["pr"] === "number" || typeof row["pr"] === "bigint" ? Number(row["pr"]) : null,
  at: String(row["at"]),
  releasedAt: typeof row["released_at"] === "string" ? row["released_at"] : null,
});

/** The holds the crew wrote after a merge, across runs, as the file lasts across nights. */
export class MergeHolds {
  constructor(private readonly db: Database) {}

  add(hold: Omit<MergeHold, "id" | "releasedAt">): void {
    this.db.prepare("INSERT INTO merge_holds (run_id, kind, text, pr, at) VALUES (?, ?, ?, ?, ?)").run(hold.runId, hold.kind, hold.text, hold.pr, hold.at);
  }

  /** The newest hold the crew wrote, released or not. */
  latest(): MergeHold | undefined {
    const row = this.db.prepare("SELECT * FROM merge_holds ORDER BY id DESC LIMIT 1").get();
    return row === undefined ? undefined : toHold(row);
  }

  release(id: number, at: string): void {
    this.db.prepare("UPDATE merge_holds SET released_at = ? WHERE id = ? AND released_at IS NULL").run(at, id);
  }
}
