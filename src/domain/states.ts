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
  "HELD_FOR_PERSON",
  "PARKED",
  "SUPERSEDED",
  "QUARANTINED",
] as const;

export type JobState = (typeof JOB_STATES)[number];

/**
 * A job HELD_FOR_PERSON has an open pull request that a person decides on, by the autonomy policy or the merge switch.
 * The crew never touches it again: it is neither a failure nor a warning.
 */
const TERMINAL: ReadonlySet<JobState> = new Set<JobState>(["SKIPPED", "MERGED", "HELD_FOR_PERSON", "PARKED", "SUPERSEDED", "QUARANTINED"]);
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
  // A git command failed for a reason that is neither a refusal nor the network, such as a stale lock file. Critical.
  "git_failed",
  "head_changed",
  "main_moved",
  // The model answered the probe but not this job, twice in a row. Not critical: the night goes on.
  "model_refused",
  "orphan_alive",
  "permission_denied",
  "retest_failed",
  "review_changed_files",
  "review_undecided",
  "unexplained",
  "workflow_changed",
  // A worktree's .git is not the one the crew made. Critical: the worktree is kept for a person to look at.
  "worktree_tampered",
] as const;

export type ParkReason = (typeof PARK_REASONS)[number];

const CRITICAL_PARKS: ReadonlySet<ParkReason> = new Set<ParkReason>([
  "conflict",
  "git_failed",
  "orphan_alive",
  "permission_denied",
  "review_changed_files",
  "unexplained",
  "worktree_tampered",
]);

export const isCriticalPark = (reason: ParkReason): boolean => CRITICAL_PARKS.has(reason);
