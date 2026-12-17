import { failedAttempt, passed, skipped, type StepResult } from "../domain/step-result.js";
import type { JobRun } from "../omega/job-run.js";

export async function breakCandidate(run: JobRun): Promise<StepResult> {
  const { attempt, services } = run;
  if (run.attemptIsOver) return skipped(attempt.detail);
  const { baseSha, candidateSha } = run;
  const context = run.context("breaker", "break");
  const { same, notes } = await services.adapters.behaviour.compare(context, { baseSha, candidateSha });
  if (same === true) return passed("the candidate behaves like the base");
  return failedAttempt(attempt.id, "the candidate behaves differently", [{ source: "breaker", text: notes }]);
}
