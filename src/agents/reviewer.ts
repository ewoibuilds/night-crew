import { failedAttempt, parked, passed, skipped, type StepResult } from "../domain/step-result.js";
import type { JobRun } from "../omega/job-run.js";
import type { ReviewVerdict } from "../store/reviews.js";
import { candidateIsUnchanged, isVerdict } from "./verifier.js";

function toResult(run: JobRun, { approved, reason }: ReviewVerdict, note: string): StepResult {
  if (approved) return passed(note);
  return failedAttempt(run.attempt.id, "the Reviewer refused the candidate", [{ source: "reviewer", text: reason }]);
}

export async function review(run: JobRun): Promise<StepResult> {
  const { services } = run;
  if (run.attemptIsOver) return skipped(run.attempt.detail);
  const { candidateSha: sha } = run;
  const { reviewer } = services.adapters;
  const key = { sha, model: reviewer.model, promptVersion: reviewer.promptVersion };
  const stored = services.store.reviews.find(key);
  if (stored !== undefined) return toResult(run, stored, "the stored verdict for this commit still holds");

  const verdict = await reviewer.review(run.context("reviewer", "review"), sha);
  if (!(await candidateIsUnchanged(run))) {
    return parked("review_changed_files", "the worktree changed during a review that must only read");
  }
  if (!isVerdict(verdict)) return parked("unexplained", "the Reviewer's verdict was not recognised");
  services.store.reviews.save(key, verdict);
  return toResult(run, verdict, "the Reviewer has no objection");
}
