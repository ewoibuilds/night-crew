import { JOB_STATES, type JobState } from "../../src/domain/states.js";
import type { LogLine } from "../../src/runlog/chain.js";

export type PlugSignal = "SIGKILL" | "SIGHUP";

export interface KillPoint {
  readonly name: string;
  readonly matches: (line: LogLine) => boolean;
  /** The step the restart must name. After SIGHUP the current step still finishes, so it can be a later one. */
  readonly resumesAt: Readonly<Record<PlugSignal, string>>;
}

const same = (step: string): KillPoint["resumesAt"] => ({ SIGKILL: step, SIGHUP: step });

const RESUME_AFTER_STATE: Readonly<Record<JobState, KillPoint["resumesAt"]>> = {
  DISCOVERED: same("plan"),
  PLANNED: { SIGKILL: "plan", SIGHUP: "lease" },
  SKIPPED: { SIGKILL: "plan", SIGHUP: "lease" },
  SUPERSEDED: { SIGKILL: "plan", SIGHUP: "lease" },
  LEASED: same("lease"),
  WORKTREE_READY: same("lease"),
  FIXING: same("fix"),
  CANDIDATE: same("fingerprint"),
  VERIFYING: same("verify"),
  BREAKING: same("break"),
  // The candidate is pushed first, because the fork's CI analyses what was pushed.
  ANALYSING: same("push"),
  REVIEWING: same("review"),
  GATE_OK: same("open_pr"),
  // A stale branch is updated before the merge check.
  PR_OPEN: same("update"),
  MERGED: same("lease"),
  // The held job's pull request stays open, and the next planned job starts.
  HELD_FOR_PERSON: same("lease"),
  PARKED: same("round_end"),
  QUARANTINED: same("lease"),
};

const EFFECTS: Readonly<Record<string, KillPoint["resumesAt"]>> = {
  push: { SIGKILL: "push", SIGHUP: "analyse" },
  open_pr: { SIGKILL: "open_pr", SIGHUP: "update" },
  update_branch: { SIGKILL: "update", SIGHUP: "retest" },
  merge: { SIGKILL: "merge", SIGHUP: "lease" },
};

export const KILL_POINTS: readonly KillPoint[] = [
  ...JOB_STATES.map((state) => ({
    name: `state:${state}`,
    matches: ({ event, data }: LogLine) => event === "job.state" && data?.["state"] === state,
    resumesAt: RESUME_AFTER_STATE[state],
  })),
  ...Object.entries(EFFECTS).flatMap(([kind, resumesAt]) => [
    { name: `intent:${kind}`, matches: ({ event, result }: LogLine) => event === "intent.written" && result === kind, resumesAt },
    { name: `effect:${kind}`, matches: ({ event, result }: LogLine) => event === "effect.done" && result === kind, resumesAt },
  ]),
  // Between two rounds, and during the scout and plan of round 2.
  { name: "round:end:1", matches: ({ event, data }: LogLine) => event === "round.end" && data?.["round"] === 1, resumesAt: same("scout") },
  { name: "round:start:2", matches: ({ event, data }: LogLine) => event === "round.start" && data?.["round"] === 2, resumesAt: same("scout") },
  {
    // The ranking of round 1 is saved, and no job of the round is planned yet.
    name: "plan:ranked:1",
    matches: ({ event, data }: LogLine) => event === "planner.rank" && data?.["round"] === 1,
    resumesAt: { SIGKILL: "plan", SIGHUP: "lease" },
  },
  {
    // The Fixer's candidate is saved and handed to the Verifier, in the same transaction as the CANDIDATE state.
    name: "handoff:candidate_ready",
    matches: ({ event, result }: LogLine) => event === "agent.handoff" && result === "candidate_ready",
    resumesAt: same("fingerprint"),
  },
  {
    name: "round:scouted:2",
    matches: ({ event, data }: LogLine) => event === "step.done" && data?.["step"] === "scout" && data["round"] === 2,
    resumesAt: same("plan"),
  },
];

export function killPoint(name: string): KillPoint {
  const point = KILL_POINTS.find((item) => item.name === name);
  if (point === undefined) throw new Error(`There is no kill point ${name}.`);
  return point;
}
