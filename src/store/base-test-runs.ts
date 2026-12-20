import type { Database } from "./database.js";

/** The base's own tests on the base commit: the test ids that passed and those that failed or errored. */
export interface BaseTestRun {
  readonly baseSha: string;
  readonly passed: readonly string[];
  readonly failed: readonly string[];
  /** When the run was saved, by the crew's clock. */
  readonly at: string;
}

const idsOf = (text: unknown): string[] | undefined => {
  try {
    const value: unknown = JSON.parse(String(text));
    return Array.isArray(value) && value.every((id) => typeof id === "string") ? (value as string[]) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The Breaker's run of the base's tests on the base commit depends only on that commit, so it is kept for the night
 * and used again by every later attempt on the same base, also after a restart. A record that cannot be read is none.
 */
export class BaseTestRuns {
  constructor(private readonly db: Database) {}

  find(runId: string, baseSha: string): BaseTestRun | undefined {
    const row = this.db.prepare("SELECT passed, failed, at FROM base_test_runs WHERE run_id = ? AND base_sha = ?").get(runId, baseSha);
    if (row === undefined) return undefined;
    const passed = idsOf(row["passed"]);
    const failed = idsOf(row["failed"]);
    return passed === undefined || failed === undefined ? undefined : { baseSha, passed, failed, at: String(row["at"]) };
  }

  save(runId: string, run: BaseTestRun): void {
    this.db
      .prepare("INSERT OR REPLACE INTO base_test_runs (run_id, base_sha, passed, failed, at) VALUES (?, ?, ?, ?, ?)")
      .run(runId, run.baseSha, JSON.stringify(run.passed), JSON.stringify(run.failed), run.at);
  }
}
