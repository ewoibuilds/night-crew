import { join } from "node:path";
import type { HostPaths } from "../config/host.js";
import { REVIEWER_TIRION_LIMITS, type TirionLimits } from "../config/limits.js";
import { REVIEWER_MODEL, type ReviewerModel } from "../config/models.js";
import { buildReviewBrief, MAX_REVIEW_DIFF_BYTES, readReviewText, reviewDiffBytes } from "../agents/reviewer-brief.js";
import { FatalError } from "../domain/stop-reasons.js";
import { reviewerArgs } from "./tirion-command.js";
import { runTirion } from "./tirion-process.js";
import { judgeRun } from "./tirion-result.js";
import type { AttemptContext, Reviewer, ReviewOutcome, Worktrees } from "./types.js";

export interface TirionReviewerOptions {
  readonly host: HostPaths;
  /** Where result files go, such as `state/tirion`. Never inside a worktree. */
  readonly resultFolder: string;
  readonly worktrees: Pick<Worktrees, "diff">;
  readonly model?: ReviewerModel;
  readonly limits?: TirionLimits;
}

/**
 * The real Reviewer: one Tirion session in ask mode with workspace access, with the diff in the brief as data. It only
 * reads: the brief says so, and the Reviewer step parks a job whose worktree changed. Its verdict is its final text,
 * which must be exactly one JSON object that matches `REVIEW_SCHEMA`.
 */
export class TirionReviewer implements Reviewer {
  readonly model: string;
  readonly promptVersion: string;
  private readonly runs = new Map<string, number>();

  constructor(private readonly options: TirionReviewerOptions) {
    const model = options.model ?? REVIEWER_MODEL;
    this.model = `${model.providerProfile}/${model.model}`;
    this.promptVersion = model.promptVersion;
  }

  async review(context: AttemptContext, commits: { readonly baseSha: string; readonly candidateSha: string }): Promise<ReviewOutcome> {
    const { host, resultFolder, worktrees, model = REVIEWER_MODEL, limits = REVIEWER_TIRION_LIMITS } = this.options;
    const { files, patch } = await worktrees.diff(context.worktree, commits.baseSha);
    const bytes = reviewDiffBytes(patch);
    if (bytes > MAX_REVIEW_DIFF_BYTES) {
      return { outcome: "undecided", reasons: [`the diff is ${bytes} bytes, over the Reviewer's limit of ${MAX_REVIEW_DIFF_BYTES}`], tokens: null, usdMicros: null };
    }
    const brief = buildReviewBrief({ jobKey: context.jobKey, ...commits, files, patch });
    const run = (this.runs.get(context.attemptId) ?? 0) + 1;
    this.runs.set(context.attemptId, run);
    const resultFile = join(resultFolder, `${context.attemptId}-review-${run}.json`);
    const args = reviewerArgs({ worktree: context.worktree, resultFile, model, ...limits });
    const result = await runTirion(context, host, { args, stdin: brief, resultFile, timeoutSeconds: limits.timeoutSeconds });
    const { action, reason } = judgeRun(result, { crewStopped: context.signal.aborted });
    if (action === "fatal") throw new FatalError(`The Reviewer cannot run: ${reason}.`);
    const spent = { tokens: result.tokens, usdMicros: result.usdMicros ?? null };
    if (action === "park_denied") return { outcome: "permission_denied", reasons: [`the Reviewer was denied a permission: ${reason}`], ...spent };
    if (action !== "continue") return { outcome: "undecided", reasons: [`the Reviewer ended with ${reason}`], ...spent };
    const answer = readReviewText(result.finalText);
    if (answer === undefined) return { outcome: "undecided", reasons: ["the Reviewer's answer is not one JSON object that matches the schema"], ...spent };
    const outcome = answer.verdict === "APPROVE" ? "approved" : answer.verdict === "REQUEST_CHANGES" ? "refused" : "undecided";
    return { outcome, reasons: answer.reasons, ...spent };
  }
}
