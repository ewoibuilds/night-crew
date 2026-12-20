import type { StepResult } from "./step-result.js";
import type { CrewRole, CrewStep } from "./steps.js";

/** The fixed reason codes of an `agent.handoff` line. A line never carries free text. */
export const HANDOFF_REASONS = [
  "round_started",
  "issues_found",
  "planned",
  "attempt_started",
  "findings_returned",
  "candidate_ready",
  "no_candidate",
  "checks_passed",
  "checks_failed",
  "behaviour_held",
  "behaviour_broken",
  "pushed",
  "gate_passed",
  "gate_failed",
  "approved",
  "refused",
  "ready_for_gate",
  "branch_ready",
  "merge_ready",
  "failure_passed_on",
  "step_passed",
  "step_failed",
] as const;

export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export const AGENT_HANDOFF = "agent.handoff";

export const isHandoffReason = (value: unknown): value is HandoffReason => (HANDOFF_REASONS as readonly unknown[]).includes(value);

/** What the finished step's result means for the role that takes the job next. */
const PASSED: Partial<Record<CrewStep, HandoffReason>> = {
  scout: "issues_found",
  plan: "planned",
  fix: "candidate_ready",
  verify: "checks_passed",
  break: "behaviour_held",
  push: "pushed",
  analyse: "gate_passed",
  gate: "gate_passed",
  review: "approved",
  decide: "ready_for_gate",
  update: "branch_ready",
  retest: "checks_passed",
  merge_check: "merge_ready",
};

const FAILED: Partial<Record<CrewStep, HandoffReason>> = {
  fix: "no_candidate",
  fingerprint: "checks_failed",
  verify: "checks_failed",
  break: "behaviour_broken",
  analyse: "gate_failed",
  review: "refused",
};

/**
 * The reason a job moves on after `step` ended with `result`. `begin_attempt` hands the Fixer a first attempt, or the
 * findings of the attempts before it.
 */
export function handoffReason(step: CrewStep, result: StepResult["result"], attemptNumber?: number): HandoffReason {
  if (step === "begin_attempt") return (attemptNumber ?? 1) > 1 ? "findings_returned" : "attempt_started";
  if (result === "skipped") return "failure_passed_on";
  if (result === "failed") return FAILED[step] ?? "step_failed";
  return PASSED[step] ?? "step_passed";
}

/** The facts of one handoff line. Only a delivery between two roles is a handoff. */
export interface HandoffFacts {
  readonly from: CrewRole;
  readonly to: CrewRole;
  readonly reason: HandoffReason;
  readonly step: CrewStep;
  readonly delivery: string;
  readonly attemptId: string | null;
}
