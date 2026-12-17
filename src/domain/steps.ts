import type { JobState } from "./states.js";

export const JOB_STEPS = [
  "lease",
  "worktree",
  "begin_attempt",
  "fix",
  "fingerprint",
  "verify",
  "break",
  "analyse",
  "review",
  "decide",
  "gate",
  "push",
  "open_pr",
  "merge_check",
  "merge",
] as const;

export type JobStep = (typeof JOB_STEPS)[number];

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

export const STEP_ROLES: Readonly<Record<JobStep, CrewRole>> = {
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
  merge_check: "verifier",
  merge: "supervisor",
};

/** After a failed check the state stays where it is while the remaining checks pass the failure on. */
const AFTER_FAILURE: readonly JobStep[] = ["break", "analyse", "review", "decide", "begin_attempt"];

/** The steps a saved checkpoint may continue with, for each state. Anything else cannot be explained. */
export const NEXT_STEPS: Readonly<Partial<Record<JobState, readonly JobStep[]>>> = {
  LEASED: ["worktree"],
  WORKTREE_READY: ["begin_attempt"],
  FIXING: ["fix", "fingerprint", "verify", ...AFTER_FAILURE],
  CANDIDATE: ["fingerprint", "verify", ...AFTER_FAILURE],
  VERIFYING: ["verify", ...AFTER_FAILURE],
  BREAKING: AFTER_FAILURE,
  ANALYSING: ["analyse", "review", "decide", "begin_attempt"],
  REVIEWING: ["review", "decide", "gate", "begin_attempt"],
  GATE_OK: ["push", "open_pr"],
  PR_OPEN: ["merge_check", "merge"],
};

export const stepNumber = (step: JobStep): number => JOB_STEPS.indexOf(step) + 1;

export function asJobStep(value: string | undefined): JobStep | undefined {
  return JOB_STEPS.find((step) => step === value);
}
