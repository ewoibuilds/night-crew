import type { ReviewOutcome } from "../adapters/types.js";
import type { Finding } from "../domain/findings.js";
import { failedAttempt, parked, passed, returned, skipped, type StepResult } from "../domain/step-result.js";
import { modelRefusedJob, modelRefusedNote } from "../omega/model-outage.js";
import type { JobRun } from "../omega/job-run.js";
import { timeOf } from "../omega/services.js";
import type { ReviewVerdict } from "../store/reviews.js";
import type { TokenSpend } from "../store/tokens.js";
import { MAX_REVIEW_DIFF_BYTES, reviewDiffBytes } from "./reviewer-brief.js";
import { candidateIsUnchanged } from "./verifier.js";

const OUTCOMES: ReadonlySet<unknown> = new Set(["approved", "refused", "undecided", "permission_denied", "model_unavailable"]);

export const NO_REASON = "no reason was given";

const reasonText = (reasons: readonly string[]): string => (reasons.length === 0 ? NO_REASON : reasons.join("; "));

const counted = (count: number): string => `${count} ${count === 1 ? "reason" : "reasons"}`;

/**
 * The model's reasons as findings of the attempt. The next attempt reads them inside an untrusted-data block; they never
 * go to a note, the log or Slack, since they can carry words planted in the diff.
 */
const asFindings = (reasons: readonly string[]): Finding[] =>
  (reasons.some((reason) => reason.trim() !== "") ? reasons.filter((reason) => reason.trim() !== "") : [NO_REASON]).map((text) => ({ source: "reviewer", text }));

const refusal = (run: JobRun, note: string, reasons: readonly string[]): StepResult => failedAttempt(run.attempt.id, note, asFindings(reasons));

/** The approval and when the crew recorded it for this attempt, read back for the handoff comment on its pull request. */
const approvalData = (run: JobRun) => ({ data: { attempt_id: run.attempt.id, verdict: "approved", reviewed_at: timeOf(run.services) } });

function storedResult(run: JobRun, { approved, reason }: ReviewVerdict): StepResult {
  if (approved) return passed("the stored verdict for this commit still holds", approvalData(run));
  return refusal(run, "the stored verdict refused the candidate (its reasons are in the findings)", [reason]);
}

const isOutcome = (answer: Partial<ReviewOutcome> | undefined): answer is ReviewOutcome =>
  OUTCOMES.has(answer?.outcome) &&
  typeof answer?.cause === "string" &&
  Array.isArray(answer.reasons) &&
  answer.reasons.every((reason) => typeof reason === "string");

/**
 * The worktree's content hash is read before and after the review. A review that changed it failed, whatever its
 * verdict. Only an approval or a refusal is stored; an undecided review parks the job and is asked again next time.
 * A permission Tirion denied parks the job as `permission_denied`, and nothing is stored.
 * A diff too large for the Reviewer to see whole parks the job as undecided, and no Reviewer starts. A stop of the
 * crew during the review decides nothing: the review is asked again after the restart.
 */
export async function review(run: JobRun): Promise<StepResult> {
  const { services } = run;
  if (run.attemptIsOver) return skipped(run.attempt.detail);
  const { candidateSha: sha, baseSha } = run;
  const { reviewer, worktrees } = services.adapters;
  const key = { sha, model: reviewer.model, promptVersion: reviewer.promptVersion };
  const stored = services.store.reviews.find(key);
  // A stored verdict used again means no run, and so no tokens.
  if (stored !== undefined) return { ...storedResult(run, stored), spend: [] };

  const context = run.context("reviewer", "review");
  const bytes = reviewDiffBytes((await worktrees.diff(context.worktree, baseSha)).patch);
  if (bytes > MAX_REVIEW_DIFF_BYTES) {
    const note = `the diff is ${bytes} bytes, over the Reviewer's limit of ${MAX_REVIEW_DIFF_BYTES}`;
    return parked("review_undecided", note, { spend: [] });
  }
  const before = await worktrees.inspect(context.worktree);
  const answer = await reviewer.review(context, { baseSha, candidateSha: sha });
  services.stop.cancel.throwIfAborted();
  const after = await worktrees.inspect(context.worktree);
  const spend: TokenSpend[] = [{ role: "reviewer", attemptId: run.attempt.id, tokens: answer?.tokens ?? null, usdMicros: answer?.usdMicros ?? null }];
  const changed = before === undefined || before.contentHash !== after?.contentHash || before.headSha !== after.headSha;
  if (changed || !(await candidateIsUnchanged(run))) {
    return parked("review_changed_files", "the worktree changed during a review that must only read", { spend });
  }
  if (!isOutcome(answer)) return parked("unexplained", "the Reviewer's verdict was not recognised", { spend });
  if (answer.outcome === "model_unavailable") {
    if (modelRefusedJob(services, run.job.key, run.attempt.number)) {
      const note = modelRefusedNote("Reviewer", run.attempt.number);
      return parked("model_refused", note, { attempt: { id: run.attempt.id, status: "discarded", detail: note }, spend });
    }
    const note = `${answer.cause}; attempt ${run.attempt.number} is discarded and the job waits for the model`;
    return returned(run.attempt.id, note, { role: "reviewer", failed: answer.failedMessage ?? null });
  }
  // Every note below is the crew's own text. The model's reasons are saved as findings only.
  const findings = { findings: asFindings(answer.reasons), findingsAttemptId: run.attempt.id, spend };
  if (answer.outcome === "permission_denied") return parked("permission_denied", answer.cause, findings);
  if (answer.outcome === "undecided") return parked("review_undecided", `the Reviewer did not approve: ${answer.cause}`, findings);
  const approved = answer.outcome === "approved";
  services.store.reviews.save(key, { approved, reason: reasonText(answer.reasons) });
  if (approved) return passed("the Reviewer has no objection", { spend, ...approvalData(run) });
  return { ...refusal(run, `the Reviewer refused the candidate (${counted(answer.reasons.length)}, in the findings)`, answer.reasons), spend };
}
