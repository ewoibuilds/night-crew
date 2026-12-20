import type { SQLOutputValue } from "node:sqlite";
import type { AutonomyMode, ChangeKind } from "../config/autonomy.js";
import type { CrewRole } from "../domain/steps.js";
import type { JobState, ParkReason } from "../domain/states.js";
import { assertTransition } from "../domain/transitions.js";
import type { BehaviourVerdict } from "../adapters/types.js";
import type { Database } from "./database.js";

export interface IssueFacts {
  readonly issueKey: string;
  readonly rule: string;
  readonly severity: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly fileHash: string;
}

export interface JobDetails {
  readonly rank: number;
  readonly planNote: string;
  readonly parkReason: ParkReason | null;
  readonly attemptId: string | null;
  readonly baseSha: string | null;
  readonly candidateSha: string | null;
  readonly fingerprint: string | null;
  readonly prNumber: number | null;
  readonly crashes: number;
  /** The night and round that last planned the job. */
  readonly plannedRun: string | null;
  readonly plannedRound: number | null;
  /** The behaviour check's verdict for the current candidate, or null before it ran. */
  readonly behaviour: BehaviourVerdict | null;
  /**
   * After an update of the pull request branch, the committer date of the head GitHub made, by GitHub's clock. Only
   * check runs that started at or after it count. Null until the branch is updated.
   */
  readonly checksSince: string | null;
  /** The kind of change and its autonomy mode, saved by the Planner. Null for a job planned before they were kept. */
  readonly changeKind: ChangeKind | null;
  readonly autonomyMode: AutonomyMode | null;
  /** Why a job is held for a person: its autonomy mode, or the merge switch. Null for a job that is not held. */
  readonly heldBy: HeldBy | null;
  /** The changed lines of the current candidate's diff, as the guards count them. Null before the Verifier ran. */
  readonly diffLines: number | null;
}

export type HeldBy = "policy" | "switch";

export interface Job extends IssueFacts, JobDetails {
  readonly key: string;
  readonly state: JobState;
  readonly generation: number;
}

export interface JobChange {
  readonly jobKey: string;
  /** The generation this writer last saw. A newer one in the database means another worker took over. */
  readonly generation: number;
  readonly to?: JobState;
  readonly actor: CrewRole;
  readonly reason: string;
  readonly at: string;
  readonly details?: Partial<JobDetails>;
}

export class StaleGenerationError extends Error {
  override readonly name = "StaleGenerationError";

  constructor(jobKey: string, generation: number) {
    super(`Refused a write for job ${jobKey} with the old generation ${generation}.`);
  }
}

const text = (value: SQLOutputValue | undefined): string | null => (typeof value === "string" ? value : null);
const whole = (value: SQLOutputValue | undefined): number | null => (typeof value === "number" ? value : null);

function toJob(row: Record<string, SQLOutputValue>): Job {
  return {
    key: String(row["job_key"]),
    issueKey: String(row["issue_key"]),
    rule: String(row["rule"]),
    severity: String(row["severity"]),
    file: String(row["file"]),
    line: Number(row["line"]),
    message: String(row["message"]),
    fileHash: String(row["file_hash"]),
    state: String(row["state"]) as JobState,
    generation: Number(row["generation"]),
    rank: Number(row["rank"]),
    planNote: String(row["plan_note"]),
    parkReason: text(row["park_reason"]) as ParkReason | null,
    attemptId: text(row["attempt_id"]),
    baseSha: text(row["base_sha"]),
    candidateSha: text(row["candidate_sha"]),
    fingerprint: text(row["fingerprint"]),
    prNumber: whole(row["pr_number"]),
    crashes: Number(row["crashes"]),
    plannedRun: text(row["planned_run"]),
    plannedRound: whole(row["planned_round"]),
    behaviour: text(row["behaviour"]) as BehaviourVerdict | null,
    checksSince: text(row["checks_since"]),
    changeKind: text(row["change_kind"]) as ChangeKind | null,
    autonomyMode: text(row["autonomy_mode"]) as AutonomyMode | null,
    heldBy: text(row["held_by"]) as HeldBy | null,
    diffLines: whole(row["diff_lines"]),
  };
}

/** Methods that write expect the caller to have opened a transaction. */
export class JobStore {
  constructor(private readonly db: Database) {}

  get(key: string): Job | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE job_key = ?").get(key);
    return row === undefined ? undefined : toJob(row);
  }

  /** When the job last changed, on the crew's clock: every saved step changes it. */
  updatedAt(key: string): string | undefined {
    const row = this.db.prepare("SELECT updated_at FROM jobs WHERE job_key = ?").get(key);
    return row === undefined ? undefined : String(row["updated_at"]);
  }

  require(key: string): Job {
    const job = this.get(key);
    if (job === undefined) throw new Error(`There is no job ${key}.`);
    return job;
  }

  all(): Job[] {
    return this.db.prepare("SELECT * FROM jobs ORDER BY rank, job_key").all().map(toJob);
  }

  /** Every job of one SonarQube issue, whatever its file's hash, oldest change first. */
  ofIssue(issueKey: string): Job[] {
    return this.db.prepare("SELECT * FROM jobs WHERE issue_key = ? ORDER BY updated_at, job_key").all(issueKey).map(toJob);
  }

  insert(key: string, facts: IssueFacts, actor: CrewRole, at: string): boolean {
    if (this.get(key) !== undefined) return false;
    this.db
      .prepare(
        `INSERT INTO jobs (job_key, issue_key, rule, severity, file, line, message, file_hash, state, generation, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DISCOVERED', 1, ?)`,
      )
      .run(key, facts.issueKey, facts.rule, facts.severity, facts.file, facts.line, facts.message, facts.fileHash, at);
    this.recordTransition(key, null, "DISCOVERED", actor, 1, "issue found", at);
    return true;
  }

  apply(change: JobChange): Job {
    const current = this.require(change.jobKey);
    if (current.generation !== change.generation) throw new StaleGenerationError(change.jobKey, change.generation);
    if (change.to !== undefined) assertTransition(change.jobKey, current.state, change.to);
    const generation = current.generation + 1;
    const next: Job = { ...current, ...change.details, state: change.to ?? current.state, generation };
    this.db
      .prepare(
        `UPDATE jobs SET state = ?, generation = ?, rank = ?, plan_note = ?, park_reason = ?, attempt_id = ?, base_sha = ?,
           candidate_sha = ?, fingerprint = ?, pr_number = ?, crashes = ?, planned_run = ?, planned_round = ?, behaviour = ?, checks_since = ?,
           change_kind = ?, autonomy_mode = ?, held_by = ?, diff_lines = ?, updated_at = ?
         WHERE job_key = ? AND generation = ?`,
      )
      .run(
        next.state,
        next.generation,
        next.rank,
        next.planNote,
        next.parkReason,
        next.attemptId,
        next.baseSha,
        next.candidateSha,
        next.fingerprint,
        next.prNumber,
        next.crashes,
        next.plannedRun,
        next.plannedRound,
        next.behaviour,
        next.checksSince,
        next.changeKind,
        next.autonomyMode,
        next.heldBy,
        next.diffLines,
        change.at,
        change.jobKey,
        change.generation,
      );
    if (change.to !== undefined) {
      this.recordTransition(change.jobKey, current.state, change.to, change.actor, generation, change.reason, change.at);
    }
    return next;
  }

  private recordTransition(
    key: string,
    from: JobState | null,
    to: JobState,
    actor: CrewRole,
    generation: number,
    reason: string,
    at: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO transitions (job_key, from_state, to_state, actor, generation, reason, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(key, from, to, actor, generation, reason, at);
  }
}
