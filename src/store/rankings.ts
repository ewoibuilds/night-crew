import type { SQLOutputValue } from "node:sqlite";
import type { Database } from "./database.js";

/** Why the Planner's model picked a job. The list is fixed: anything else the model says becomes `other`. */
export const PICK_REASONS = ["high_severity", "proven_rule", "quick_win", "spread_files", "after_failure_lower", "other"] as const;

export type PickReason = (typeof PICK_REASONS)[number];

/** The reason of a round the rules ranked because no job was eligible. It says nothing about the model. */
export const NOTHING_TO_RANK = "there was no eligible job to rank";

/** Each reason code in plain words, for the sign-off, the briefing and the decision card. */
export const PICK_REASON_WORDS: Readonly<Record<PickReason, string>> = {
  high_severity: "its SonarQube severity is high",
  proven_rule: "its rule has merged before",
  quick_win: "it is a small test or docs change",
  spread_files: "no recent job touched its file",
  after_failure_lower: "its rule failed before, so it goes later",
  other: "the model gave another reason",
};

export const isPickReason = (value: unknown): value is PickReason => PICK_REASONS.some((reason) => reason === value);

export interface Pick {
  readonly key: string;
  readonly reason: PickReason;
}

/** One model run of the ranking, as Tirion reported it. A missing figure is null. */
export interface RankSpend {
  readonly tokens: number | null;
  readonly usdMicros: number | null;
}

/**
 * How one round was ordered: by the model, with its picks in order, or by the rules alone, with the reason. Saved before
 * any job of the round is planned, so a resumed round reads it back and never asks the model again.
 */
export interface RoundRanking {
  readonly runId: string;
  readonly round: number;
  readonly result: "model" | "rules_only";
  /** Empty when ranked by the rules only. */
  readonly picks: readonly Pick[];
  /** Null when no model was asked. */
  readonly model: string | null;
  readonly promptVersion: string | null;
  /** One entry per model run, also for a run whose answer was refused. */
  readonly spend: readonly RankSpend[];
  /** Why the round is ranked by rules only, in the crew's own words. Null when the model ranked it. */
  readonly reason: string | null;
  readonly at: string;
}

const text = (value: SQLOutputValue | undefined): string | null => (typeof value === "string" ? value : null);

const countOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);

function parsed(value: SQLOutputValue | undefined): unknown[] {
  try {
    const list: unknown = JSON.parse(String(value ?? "[]"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const fieldsOf = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

function toRanking(row: Record<string, SQLOutputValue>): RoundRanking {
  const picks = parsed(row["picks"]).flatMap((item) => {
    const { key, reason } = fieldsOf(item);
    return typeof key === "string" && isPickReason(reason) ? [{ key, reason }] : [];
  });
  const spend = parsed(row["spend"]).map((item) => {
    const { tokens, usdMicros } = fieldsOf(item);
    return { tokens: countOrNull(tokens), usdMicros: countOrNull(usdMicros) };
  });
  return {
    runId: String(row["run_id"]),
    round: Number(row["round"]),
    result: row["result"] === "model" ? "model" : "rules_only",
    picks,
    model: text(row["model"]),
    promptVersion: text(row["prompt_version"]),
    spend,
    reason: text(row["reason"]),
    at: String(row["at"]),
  };
}

/** Methods that write expect the caller to have opened a transaction. */
export class RankingStore {
  constructor(private readonly db: Database) {}

  find(runId: string, round: number): RoundRanking | undefined {
    const row = this.db.prepare("SELECT * FROM round_rankings WHERE run_id = ? AND round = ?").get(runId, round);
    return row === undefined ? undefined : toRanking(row);
  }

  /** Saves the ranking of a round once. A round that already has one keeps it, and the saved one is returned. */
  save(ranking: RoundRanking): RoundRanking {
    this.db
      .prepare(
        `INSERT INTO round_rankings (run_id, round, result, picks, model, prompt_version, spend, reason, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, round) DO NOTHING`,
      )
      .run(
        ranking.runId,
        ranking.round,
        ranking.result,
        JSON.stringify(ranking.picks),
        ranking.model,
        ranking.promptVersion,
        JSON.stringify(ranking.spend),
        ranking.reason,
        ranking.at,
      );
    const saved = this.find(ranking.runId, ranking.round);
    if (saved === undefined) throw new Error("The ranking was not saved.");
    return saved;
  }

  /** The reason code the model picked a job for in the round that planned it, or undefined when it was ranked by rules. */
  pickOf(runId: string, round: number, jobKey: string): PickReason | undefined {
    return this.find(runId, round)?.picks.find(({ key }) => key === jobKey)?.reason;
  }
}
