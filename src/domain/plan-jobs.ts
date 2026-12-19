import { AUTONOMY, plannedAutonomy, RULE_POLICY, type AutonomyMode, type AutonomyTable, type ChangeKind, type RulePolicy } from "../config/autonomy.js";
import type { Job } from "../store/jobs.js";
import { isDeniedPath } from "./guards.js";

const SEVERITY_RISK: Readonly<Record<string, number>> = { INFO: 1, MINOR: 1, MAJOR: 2, CRITICAL: 3, BLOCKER: 4 };
const UNKNOWN_RISK = 99;

export interface PlanLimits {
  readonly maxRisk: number;
}

/** A skip is final. An eligible job is planned when its file is free and the night has room, and else waits. */
export type JobDecision = {
  readonly key: string;
  readonly to: "ELIGIBLE" | "SKIPPED";
  readonly rank: number;
  readonly risk: number;
  readonly note: string;
  /** The kind of change, from the job's file, and the mode the autonomy table and the rule table give it. */
  readonly kind: ChangeKind;
  readonly mode: AutonomyMode;
};

/** Every earlier failure on the same rule makes the next try riskier. */
export const riskOf = (severity: string, pastFailures: number): number =>
  (Object.hasOwn(SEVERITY_RISK, severity) ? (SEVERITY_RISK[severity] ?? UNKNOWN_RISK) : UNKNOWN_RISK) + pastFailures;

/**
 * A denied path is checked first, so no autonomy table can loosen it. Then a kind of change the table skips or a rule
 * the rule table skips, then risk.
 */
export function planJobs(
  jobs: readonly Job[],
  pastFailures: (rule: string) => number,
  limits: PlanLimits,
  autonomy: AutonomyTable = AUTONOMY,
  rules: readonly RulePolicy[] = RULE_POLICY,
): JobDecision[] {
  const ranked = jobs
    .map((job) => ({ job, risk: riskOf(job.severity, pastFailures(job.rule)) }))
    .sort((a, b) => a.risk - b.risk || a.job.key.localeCompare(b.job.key, "en"));
  return ranked.map(({ job, risk }, rank) => {
    const { kind, mode, row } = plannedAutonomy(job, autonomy, rules);
    const skip = (note: string): JobDecision => ({ key: job.key, to: "SKIPPED", rank, risk, note, kind, mode });
    if (isDeniedPath(job.file)) return skip(`${job.file} must never be changed by a job`);
    if (mode === "skip" && row?.mode === "skip") return skip(`${job.rule} is skipped by policy: ${row.why}`);
    if (mode === "skip") return skip(`${kind} changes are skipped by policy`);
    if (risk > limits.maxRisk) return skip(`risk ${risk} is over the limit of ${limits.maxRisk}`);
    return { key: job.key, to: "ELIGIBLE", rank, risk, note: `risk ${risk}`, kind, mode };
  });
}
