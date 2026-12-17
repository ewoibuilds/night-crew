import type { Job } from "../store/jobs.js";
import { isDeniedPath } from "./guards.js";

const SEVERITY_RISK: Readonly<Record<string, number>> = { INFO: 1, MINOR: 1, MAJOR: 2, CRITICAL: 3, BLOCKER: 4 };
const UNKNOWN_RISK = 99;

export interface PlanLimits {
  readonly maxRisk: number;
  /** How many more jobs the night can take. */
  readonly room: number;
}

export type JobDecision = {
  readonly key: string;
  readonly to: "PLANNED" | "SKIPPED";
  readonly rank: number;
  readonly note: string;
};

/** Every earlier failure on the same rule makes the next try riskier. */
export const riskOf = (severity: string, pastFailures: number): number =>
  (Object.hasOwn(SEVERITY_RISK, severity) ? (SEVERITY_RISK[severity] ?? UNKNOWN_RISK) : UNKNOWN_RISK) + pastFailures;

export function planJobs(jobs: readonly Job[], pastFailures: (rule: string) => number, limits: PlanLimits): JobDecision[] {
  const ranked = jobs
    .map((job) => ({ job, risk: riskOf(job.severity, pastFailures(job.rule)) }))
    .sort((a, b) => a.risk - b.risk || a.job.key.localeCompare(b.job.key, "en"));
  let planned = 0;
  return ranked.map(({ job, risk }, rank) => {
    const skip = (note: string): JobDecision => ({ key: job.key, to: "SKIPPED", rank, note });
    if (isDeniedPath(job.file)) return skip(`${job.file} must never be changed by a job`);
    if (risk > limits.maxRisk) return skip(`risk ${risk} is over the limit of ${limits.maxRisk}`);
    if (planned >= limits.room) return skip("the night's batch is full");
    planned += 1;
    return { key: job.key, to: "PLANNED", rank, note: `risk ${risk}, number ${planned} in the batch` };
  });
}
