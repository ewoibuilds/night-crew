export const JOB_STATES = [
  "DISCOVERED",
  "PLANNED",
  "SKIPPED",
  "LEASED",
  "WORKTREE_READY",
  "FIXING",
  "CANDIDATE",
  "VERIFYING",
  "BREAKING",
  "ANALYSING",
  "REVIEWING",
  "GATE_OK",
  "PR_OPEN",
  "MERGED",
  "PARKED",
  "SUPERSEDED",
  "QUARANTINED",
] as const;

export type JobState = (typeof JOB_STATES)[number];

const TERMINAL: ReadonlySet<JobState> = new Set<JobState>(["SKIPPED", "MERGED", "PARKED", "SUPERSEDED", "QUARANTINED"]);
const WAITING: ReadonlySet<JobState> = new Set<JobState>(["DISCOVERED", "PLANNED"]);

export const isTerminal = (state: JobState): boolean => TERMINAL.has(state);

/** A worker has taken the job and not finished it. */
export const isActive = (state: JobState): boolean => !TERMINAL.has(state) && !WAITING.has(state);

export const PARK_REASONS = [
  "attempts_exhausted",
  "checks_not_ok",
  "conflict",
  "fixer_budget_cap",
  "fixer_runs_used",
  "gate_not_ok",
  "gate_unavailable",
  "head_changed",
  "main_moved",
  "orphan_alive",
  "permission_denied",
  "retest_failed",
  "review_changed_files",
  "review_undecided",
  "unexplained",
  "workflow_changed",
] as const;

export type ParkReason = (typeof PARK_REASONS)[number];

const CRITICAL_PARKS: ReadonlySet<ParkReason> = new Set<ParkReason>([
  "conflict",
  "orphan_alive",
  "permission_denied",
  "review_changed_files",
  "unexplained",
]);

export const isCriticalPark = (reason: ParkReason): boolean => CRITICAL_PARKS.has(reason);
