import { BEHAVIOUR_VERDICTS } from "../adapters/types.js";
import { failedAttempt, passed, skipped, type StepResult } from "../domain/step-result.js";
import type { JobRun } from "../omega/job-run.js";

const PASSES = {
  held: "the candidate behaves like the base",
  not_covered: "the behaviour check could not reach the change, so there is no behaviour proof",
  not_run: "the behaviour check did not run, so there is no behaviour proof",
} as const;

/** Report-only: only `broken` fails the attempt. Every other verdict passes, and is saved for the report and the PR. */
export async function breakCandidate(run: JobRun): Promise<StepResult> {
  const { attempt, services } = run;
  if (run.attemptIsOver) return skipped(attempt.detail);
  const { baseSha, candidateSha } = run;
  const context = run.context("breaker", "break");
  const { verdict, notes } = await services.adapters.behaviour.compare(context, { baseSha, candidateSha });
  const known = BEHAVIOUR_VERDICTS.find((name) => name === verdict) ?? "not_run";
  const extra = { details: { behaviour: known }, data: { behaviour: known } };
  if (known === "broken") return failedAttempt(attempt.id, "the candidate behaves differently", [{ source: "breaker", text: notes }], extra);
  return passed(PASSES[known], extra);
}
