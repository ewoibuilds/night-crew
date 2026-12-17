import type { Database } from "./database.js";

export type TokenRole = "fixer" | "reviewer";

/** One run of a model. `tokens` is null when the run reported no count, which is never replaced by a guess. */
export interface TokenSpend {
  readonly role: TokenRole;
  readonly attemptId: string;
  readonly tokens: number | null;
}

export interface TokenSum {
  readonly tokens: number;
  readonly runs: number;
  readonly runsWithoutTokens: number;
}

export function sumOf(spend: readonly TokenSpend[]): TokenSum {
  const known = spend.flatMap(({ tokens }) => (tokens === null ? [] : [tokens]));
  return { tokens: known.reduce((sum, tokens) => sum + tokens, 0), runs: spend.length, runsWithoutTokens: spend.length - known.length };
}

/** Methods that write expect the caller to have opened a transaction. */
export class TokenStore {
  constructor(private readonly db: Database) {}

  add(where: { readonly runId: string; readonly round: number; readonly jobKey: string }, spend: TokenSpend, at: string): void {
    this.db
      .prepare("INSERT INTO token_use (run_id, round, job_key, attempt_id, role, tokens, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(where.runId, where.round, where.jobKey, spend.attemptId, spend.role, spend.tokens, at);
  }

  ofRound(runId: string, round: number): TokenSum {
    const rows = this.db.prepare("SELECT role, attempt_id, tokens FROM token_use WHERE run_id = ? AND round = ?").all(runId, round);
    return sumOf(
      rows.map((row) => ({
        role: String(row["role"]) as TokenRole,
        attemptId: String(row["attempt_id"]),
        tokens: typeof row["tokens"] === "number" ? row["tokens"] : null,
      })),
    );
  }
}
