import type { Database } from "./database.js";

/** A limit an outside cap used up before its count did. Only Fixer runs have one: Tirion's own budget cap. */
export type HeldLimit = "fixerRuns";

export interface NightHold {
  readonly what: HeldLimit;
  readonly at: string;
  readonly note: string;
}

/** Holds last for the run they were written in, so a restart of the same night keeps them. The first one counts. */
export class NightHolds {
  constructor(private readonly db: Database) {}

  add(runId: string, hold: NightHold): void {
    this.db
      .prepare("INSERT OR IGNORE INTO night_holds (run_id, what, at, note) VALUES (?, ?, ?, ?)")
      .run(runId, hold.what, hold.at, hold.note);
  }

  find(runId: string, what: HeldLimit): NightHold | undefined {
    const row = this.db.prepare("SELECT at, note FROM night_holds WHERE run_id = ? AND what = ?").get(runId, what);
    return row === undefined ? undefined : { what, at: String(row["at"]), note: String(row["note"]) };
  }
}
