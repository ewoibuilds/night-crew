import { FileMemoryStore, type MemoryRecord } from "@future-agi/omega-memory";
import { usesAnAttempt, type Attempt } from "../store/attempts.js";
import type { ParkReason } from "../domain/states.js";
import type { Job } from "../store/jobs.js";

/** Whether a job ran a second candidate after its first one failed, and whether that one merged. */
export type SecondCandidate = "won" | "failed" | "none";

export interface SecondCandidateCount {
  /** Jobs of the rule that ran a second candidate. */
  readonly ran: number;
  /** Those whose second candidate merged. */
  readonly won: number;
}

function secondCandidateOf(job: Job, attempts: readonly Attempt[]): SecondCandidate {
  // An attempt the model never answered is as if it had not started.
  const [first, second] = attempts.filter(({ status }) => status !== "discarded");
  if (first?.status !== "failed" || second === undefined || !usesAnAttempt(second.status)) return "none";
  return job.state === "MERGED" ? "won" : "failed";
}

const REMEMBERED = new Set(["MERGED", "PARKED", "QUARANTINED"]);
/**
 * Reasons that say something about the rule, and not about the night. A job the model left without an answer, back in
 * PLANNED or parked as `model_refused`, says nothing about its rule, so an outage never pushes a rule toward a skip.
 */
const FAILED: ReadonlySet<ParkReason> = new Set<ParkReason>(["attempts_exhausted", "gate_not_ok"]);
const failedTheRule = ({ state, parkReason }: Job): boolean =>
  parkReason !== "model_refused" && (state === "QUARANTINED" || (parkReason !== null && FAILED.has(parkReason)));
const SEARCH_LIMIT = 100;

const ruleTag = (rule: string): string => `rule:${rule}`;

/** What became of earlier jobs, for the Planner. It is filled from SQLite, so a crash cannot lose an outcome. */
export class OutcomesMemory {
  private readonly memory: FileMemoryStore;

  constructor(file: string) {
    this.memory = new FileMemoryStore(file);
  }

  async remember(jobs: readonly Job[], attemptsOf: (jobKey: string) => readonly Attempt[]): Promise<void> {
    for (const job of jobs) {
      if (!REMEMBERED.has(job.state)) continue;
      const known = (await this.outcomesOf(job.rule)).some(({ metadata }) => metadata?.["jobKey"] === job.key);
      if (known) continue;
      const outcome = job.state === "PARKED" ? `PARKED ${job.parkReason ?? ""}` : job.state;
      await this.memory.put(
        {
          scope: "global",
          kind: "episodic",
          content: `${job.rule} ended ${outcome} for job ${job.key}`,
          tags: [ruleTag(job.rule)],
          importance: 0.5,
          metadata: {
            jobKey: job.key,
            failed: failedTheRule(job),
            secondCandidate: secondCandidateOf(job, attemptsOf(job.key)),
          },
        },
        { deduplicate: true },
      );
    }
  }

  async failuresByRule(rules: readonly string[]): Promise<Map<string, number>> {
    const failures = new Map<string, number>();
    for (const rule of new Set(rules)) {
      const outcomes = await this.outcomesOf(rule);
      failures.set(rule, outcomes.filter(({ metadata }) => metadata?.["failed"] === true).length);
    }
    return failures;
  }

  /** Per rule, how many earlier jobs merged, so the Planner sees which rules the crew has proven. */
  async mergesByRule(rules: readonly string[]): Promise<Map<string, number>> {
    const merges = new Map<string, number>();
    for (const rule of new Set(rules)) {
      const outcomes = await this.outcomesOf(rule);
      merges.set(rule, outcomes.filter(({ content }) => content.startsWith(`${rule} ended MERGED `)).length);
    }
    return merges;
  }

  /** Per rule, how many jobs ran a second candidate and how many of those merged, so the Planner sees whether it pays off. */
  async secondCandidateByRule(rules: readonly string[]): Promise<Map<string, SecondCandidateCount>> {
    const counts = new Map<string, SecondCandidateCount>();
    for (const rule of new Set(rules)) {
      const second = (await this.outcomesOf(rule)).map(({ metadata }) => metadata?.["secondCandidate"]);
      counts.set(rule, { ran: second.filter((value) => value === "won" || value === "failed").length, won: second.filter((value) => value === "won").length });
    }
    return counts;
  }

  private async outcomesOf(rule: string): Promise<MemoryRecord[]> {
    const found = await this.memory.search({ text: rule, scopes: ["global"], tags: [ruleTag(rule)], limit: SEARCH_LIMIT });
    return found.map(({ record }) => record);
  }
}
