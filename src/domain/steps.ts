import type { JobState } from "./states.js";

export const JOB_STEPS = [
  "lease",
  "worktree",
  "begin_attempt",
  "fix",
  "fingerprint",
  "verify",
  "break",
  "push",
  "analyse",
  "review",
  "decide",
  "gate",
  "open_pr",
  "update",
  "retest",
  "merge_check",
  "merge",
] as const;

export type JobStep = (typeof JOB_STEPS)[number];

/** Done once per night, before any job starts. */
export const NIGHT_STEPS = ["scout", "plan"] as const;

export type NightStep = (typeof NIGHT_STEPS)[number];

export type CrewStep = JobStep | NightStep;

export type CrewRole =
  | "supervisor"
  | "scout"
  | "planner"
  | "fixer"
  | "verifier"
  | "breaker"
  | "reviewer"
  | "reporter"
  | "sentinel"
  | "watchdog";

export const STEP_ROLES: Readonly<Record<CrewStep, CrewRole>> = {
  scout: "scout",
  plan: "planner",
  lease: "supervisor",
  worktree: "supervisor",
  begin_attempt: "supervisor",
  fix: "fixer",
  fingerprint: "verifier",
  verify: "verifier",
  break: "breaker",
  analyse: "verifier",
  review: "reviewer",
  decide: "supervisor",
  gate: "verifier",
  push: "supervisor",
  open_pr: "supervisor",
  update: "supervisor",
  retest: "verifier",
  merge_check: "verifier",
  merge: "supervisor",
};

/**
 * The state a job enters when a step passes. The state names what comes next, so it is what a crash interrupts.
 * `push` changes no state: the analysis runs on GitHub, so the candidate is pushed while the job is ANALYSING.
 */
export const STATE_AFTER: Readonly<Partial<Record<JobStep, JobState>>> = {
  lease: "LEASED",
  worktree: "WORKTREE_READY",
  begin_attempt: "FIXING",
  fix: "CANDIDATE",
  fingerprint: "VERIFYING",
  verify: "BREAKING",
  break: "ANALYSING",
  analyse: "REVIEWING",
  gate: "GATE_OK",
  open_pr: "PR_OPEN",
  merge: "MERGED",
};

/** The steps a saved checkpoint may continue with, for each state. Anything else cannot be explained. */
export const NEXT_STEPS: Readonly<Partial<Record<JobState, readonly JobStep[]>>> = {
  LEASED: ["worktree"],
  WORKTREE_READY: ["begin_attempt"],
  FIXING: ["fix"],
  CANDIDATE: ["fingerprint"],
  VERIFYING: ["verify"],
  BREAKING: ["break"],
  ANALYSING: ["push", "analyse"],
  REVIEWING: ["review", "decide", "gate"],
  GATE_OK: ["open_pr"],
  // A merge that finds main moved goes back to `update`, so the job is still PR_OPEN there.
  PR_OPEN: ["update", "retest", "merge_check", "merge"],
};

const CHECKS: readonly JobStep[] = ["fix", "fingerprint", "verify", "break", "push", "analyse", "review", "decide", "begin_attempt"];

/** After a failed check the state stays where it is while the remaining checks pass the failure on. */
export function canContinueWith(state: JobState, next: JobStep, attemptFailed: boolean): boolean {
  if (NEXT_STEPS[state]?.includes(next) === true) return true;
  const [own] = NEXT_STEPS[state] ?? [];
  return attemptFailed && own !== undefined && CHECKS.includes(own) && CHECKS.indexOf(next) > CHECKS.indexOf(own);
}

export const stepNumber = (step: JobStep): number => JOB_STEPS.indexOf(step) + 1;

export function asJobStep(value: string | undefined): JobStep | undefined {
  return JOB_STEPS.find((step) => step === value);
}
