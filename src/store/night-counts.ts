import type { Database } from "./database.js";

export const NIGHT_LIMITS = ["jobs", "fixerRuns", "pullRequests", "merges"] as const;

export type NightLimit = (typeof NIGHT_LIMITS)[number];

/**
 * The times at which each limit was used, oldest first, since the night began. A job counts when it is leased, a Fixer
 * run when it starts (unless the model never answered it), and a pull request or merge when its intent is written, before the outside service answers.
 */
const USES: Readonly<Record<NightLimit, string>> = {
  jobs: `SELECT MIN(at) AS at FROM transitions WHERE from_state = 'PLANNED' AND to_state = 'LEASED' AND at >= ?
         GROUP BY job_key ORDER BY 1`,
  fixerRuns: "SELECT created_at AS at FROM attempts WHERE created_at >= ? AND status NOT IN ('ready', 'discarded') ORDER BY created_at",
  pullRequests: "SELECT created_at AS at FROM intents WHERE kind = 'open_pr' AND created_at >= ? ORDER BY created_at",
  merges: "SELECT created_at AS at FROM intents WHERE kind = 'merge' AND created_at >= ? ORDER BY created_at",
};

/** Counts the night's limits from the database, so a restart never resets them. */
export class NightCounts {
  constructor(private readonly db: Database) {}

  uses(limit: NightLimit, since: string): string[] {
    return this.db.prepare(USES[limit]).all(since).map((row) => String(row["at"]));
  }

  count(limit: NightLimit, since: string): number {
    return this.uses(limit, since).length;
  }

  /** When the limit was used up, or undefined while it is not. */
  reachedAt(limit: NightLimit, since: string, max: number): string | undefined {
    return max <= 0 ? since : this.uses(limit, since)[max - 1];
  }
}
