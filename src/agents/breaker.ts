import { BEHAVIOUR_VERDICTS, type BaseRunMemory } from "../adapters/types.js";
import { brokenReason } from "../domain/behaviour.js";
import { failedAttempt, passed, skipped, type StepResult } from "../domain/step-result.js";
import type { JobRun } from "../omega/job-run.js";
import { timeOf } from "../omega/services.js";

const PASSES = {
  held: "the base's tests pass against the change and ran the changed lines",
  not_covered: "the base's tests pass but never ran the changed lines",
  not_run: "the behaviour check did not run, so there is no behaviour proof",
} as const;

const NO_LIBRARY_CHANGE = "no library code changed, so there is no behaviour proof";

/** The base's own run on the base commit, kept in the store for the night by base commit, also across a restart. */
function memoryOf({ services }: JobRun): BaseRunMemory {
  const { store, runId } = services;
  return {
    find: (baseSha) => store.baseTestRuns.find(runId, baseSha),
    save: (run) => store.baseTestRuns.save(runId, { ...run, at: timeOf(services) }),
  };
}

/**
 * Runs the base's own tests against the base and against the change. Only `broken` fails the attempt, with the tests
 * that now fail as its reason. Every other verdict passes, and is saved for the report and the pull request. The check's
 * time goes into the step's check timings, as the Verifier's do.
 */
export async function breakCandidate(run: JobRun): Promise<StepResult> {
  const { attempt, services } = run;
  if (run.attemptIsOver) return skipped(attempt.detail);
  const { baseSha, candidateSha } = run;
  const context = run.context("breaker", "break");
  const started = performance.now();
  const outcome = await services.adapters.behaviour.compare(context, { baseSha, candidateSha }, memoryOf(run));
  const ms = Math.round(performance.now() - started);
  const known = BEHAVIOUR_VERDICTS.find((name) => name === outcome.verdict) ?? "not_run";
  const notes = typeof outcome.notes === "string" && outcome.notes.trim() !== "" ? { behaviour_notes: outcome.notes } : {};
  // The Breaker's notes, already masked and cut, go into the log for the decision card and the report.
  const data = { attempt_id: attempt.id, behaviour: known, checks: "behaviour", check_ms: String(ms), ...notes };
  const extra = { details: { behaviour: known }, data };
  if (known === "broken") {
    return failedAttempt(attempt.id, brokenReason(outcome.failedTests ?? []), [{ source: "breaker", text: outcome.notes }], extra);
  }
  if (known === "not_covered" && outcome.noLibraryChange === true) return passed(NO_LIBRARY_CHANGE, extra);
  return passed(PASSES[known], extra);
}
