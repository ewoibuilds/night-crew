import type { Database } from "./database.js";

export type TokenRole = "fixer" | "reviewer";

/**
 * One run of a model. `tokens` is null when the run reported no count, which is never replaced by a guess. `usdMicros`
 * is Tirion's cost estimate at API prices, in millionths of a dollar, and null when the run reported none.
 */
export interface TokenSpend {
  readonly role: TokenRole;
  readonly attemptId: string;
  readonly tokens: number | null;
  readonly usdMicros: number | null;
}

export interface TokenSum {
  readonly tokens: number;
  readonly runs: number;
  readonly runsWithoutTokens: number;
  /** The sum of the known estimates only, so read it together with `runsWithoutUsd`. */
  readonly usdMicros: number;
  readonly runsWithoutUsd: number;
}

const knownOf = (values: readonly (number | null)[]): number[] => values.flatMap((value) => (value === null ? [] : [value]));

export function sumOf(spend: readonly TokenSpend[]): TokenSum {
  const tokens = knownOf(spend.map((item) => item.tokens));
  const usd = knownOf(spend.map((item) => item.usdMicros));
  return {
    tokens: tokens.reduce((sum, value) => sum + value, 0),
    runs: spend.length,
    runsWithoutTokens: spend.length - tokens.length,
    usdMicros: usd.reduce((sum, value) => sum + value, 0),
    runsWithoutUsd: spend.length - usd.length,
  };
}

const countOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);

/** Methods that write expect the caller to have opened a transaction. */
export class TokenStore {
  constructor(private readonly db: Database) {}

  add(where: { readonly runId: string; readonly round: number; readonly jobKey: string }, spend: TokenSpend, at: string): void {
    this.db
      .prepare("INSERT INTO token_use (run_id, round, job_key, attempt_id, role, tokens, usd_micros, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(where.runId, where.round, where.jobKey, spend.attemptId, spend.role, spend.tokens, spend.usdMicros, at);
  }

  ofRound(runId: string, round: number): TokenSum {
    const rows = this.db.prepare("SELECT role, attempt_id, tokens, usd_micros FROM token_use WHERE run_id = ? AND round = ?").all(runId, round);
    return sumOf(
      rows.map((row) => ({
        role: String(row["role"]) as TokenRole,
        attemptId: String(row["attempt_id"]),
        tokens: countOrNull(row["tokens"]),
        usdMicros: countOrNull(row["usd_micros"]),
      })),
    );
  }
}
