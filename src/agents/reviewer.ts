import type { ReviewOutcome } from "../adapters/types.js";
import { failedAttempt, parked, passed, skipped, type StepResult } from "../domain/step-result.js";
import type { JobRun } from "../omega/job-run.js";
import type { ReviewVerdict } from "../store/reviews.js";
import type { TokenSpend } from "../store/tokens.js";
import { candidateIsUnchanged } from "./verifier.js";

const OUTCOMES: ReadonlySet<unknown> = new Set(["approved", "refused", "undecided"]);

const reasonText = (reasons: readonly string[]): string => (reasons.length === 0 ? "no reason was given" : reasons.join("; "));

function toResult(run: JobRun, { approved, reason }: ReviewVerdict, note: string): StepResult {
  if (approved) return passed(note);
  return failedAttempt(run.attempt.id, "the Reviewer refused the candidate", [{ source: "reviewer", text: reason }]);
}

const isOutcome = (answer: Partial<ReviewOutcome> | undefined): answer is ReviewOutcome =>
  OUTCOMES.has(answer?.outcome) && Array.isArray(answer?.reasons) && answer.reasons.every((reason) => typeof reason === "string");

/**
 * The worktree's content hash is read before and after the review. A review that changed it failed, whatever its
 * verdict. Only an approval or a refusal is stored; an undecided review parks the job and is asked again next time.
 */
export async function review(run: JobRun): Promise<StepResult> {
  const { services } = run;
  if (run.attemptIsOver) return skipped(run.attempt.detail);
  const { candidateSha: sha, baseSha } = run;
  const { reviewer, worktrees } = services.adapters;
  const key = { sha, model: reviewer.model, promptVersion: reviewer.promptVersion };
  const stored = services.store.reviews.find(key);
  // A stored verdict used again means no run, and so no tokens.
  if (stored !== undefined) return { ...toResult(run, stored, "the stored verdict for this commit still holds"), spend: [] };

  const context = run.context("reviewer", "review");
  const before = await worktrees.inspect(context.worktree);
  const answer = await reviewer.review(context, { baseSha, candidateSha: sha });
  const after = await worktrees.inspect(context.worktree);
  const spend: TokenSpend[] = [{ role: "reviewer", attemptId: run.attempt.id, tokens: answer?.tokens ?? null }];
  const changed = before === undefined || before.contentHash !== after?.contentHash || before.headSha !== after.headSha;
  if (changed || !(await candidateIsUnchanged(run))) {
    return parked("review_changed_files", "the worktree changed during a review that must only read", { spend });
  }
  if (!isOutcome(answer)) return parked("unexplained", "the Reviewer's verdict was not recognised", { spend });
  const reason = reasonText(answer.reasons);
  if (answer.outcome === "undecided") return parked("review_undecided", `the Reviewer did not approve: ${reason}`, { spend });
  const verdict = { approved: answer.outcome === "approved", reason };
  services.store.reviews.save(key, verdict);
  return { ...toResult(run, verdict, "the Reviewer has no objection"), spend };
}
