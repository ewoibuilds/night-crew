import type { JobState } from "./states.js";

const STOPPED = ["PARKED", "QUARANTINED"] as const;

/** Every allowed move. Anything that is not listed here is UNKNOWN and is refused. */
export const TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  DISCOVERED: ["PLANNED", "SKIPPED", "SUPERSEDED"],
  // SKIPPED when the job's mode is now `skip`: the table changed after it was planned, and no Fixer run is spent on it.
  PLANNED: ["LEASED", "SKIPPED", "SUPERSEDED", "PARKED"],
  SKIPPED: [],
  LEASED: ["LEASED", "WORKTREE_READY", "SUPERSEDED", ...STOPPED],
  WORKTREE_READY: ["LEASED", "FIXING", "SUPERSEDED", ...STOPPED],
  // Back to PLANNED only when the model could not be reached: the attempt is discarded as not started.
  FIXING: ["FIXING", "CANDIDATE", "PLANNED", ...STOPPED],
  CANDIDATE: ["VERIFYING", "FIXING", ...STOPPED],
  VERIFYING: ["BREAKING", "FIXING", ...STOPPED],
  BREAKING: ["ANALYSING", "FIXING", ...STOPPED],
  // SUPERSEDED from ANALYSING (before the push) or GATE_OK (before the pull request opens) only when another job's pull
  // request already covers the issue.
  ANALYSING: ["REVIEWING", "FIXING", "SUPERSEDED", ...STOPPED],
  REVIEWING: ["GATE_OK", "FIXING", "PLANNED", ...STOPPED],
  GATE_OK: ["PR_OPEN", "SUPERSEDED", ...STOPPED],
  PR_OPEN: ["MERGED", "HELD_FOR_PERSON", ...STOPPED],
  MERGED: [],
  HELD_FOR_PERSON: [],
  // Only when GitHub shows that the pull request of a merge whose call got no clear answer was merged at the tested
  // head (`reconcileUnsettled`). Nothing else leaves PARKED.
  PARKED: ["MERGED"],
  SUPERSEDED: [],
  QUARANTINED: [],
};

export class UnknownTransitionError extends Error {
  override readonly name = "UnknownTransitionError";

  constructor(
    readonly jobKey: string,
    readonly from: JobState,
    readonly to: JobState,
  ) {
    super(`UNKNOWN transition ${from} -> ${to} for job ${jobKey}.`);
  }
}

export function assertTransition(jobKey: string, from: JobState, to: JobState): void {
  if (!TRANSITIONS[from].includes(to)) throw new UnknownTransitionError(jobKey, from, to);
}
