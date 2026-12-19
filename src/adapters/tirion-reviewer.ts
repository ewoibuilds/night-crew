import { join } from "node:path";
import type { HostPaths } from "../config/host.js";
import { REVIEWER_TIRION_LIMITS, type TirionLimits } from "../config/limits.js";
import { REVIEWER_MODEL, type ReviewerModel } from "../config/models.js";
import { buildReviewBrief, MAX_REVIEW_DIFF_BYTES, readReviewText, reviewDiffBytes } from "../agents/reviewer-brief.js";
import { FatalError } from "../domain/stop-reasons.js";
import { reviewerArgs } from "./tirion-command.js";
import { runTirion } from "./tirion-process.js";
import { judgeRun } from "./tirion-result.js";
import { asksText } from "./tirion-stream.js";
import type { Mask } from "../runlog/mask.js";
import type { AttemptContext, Reviewer, ReviewOutcome, Worktrees } from "./types.js";

export interface TirionReviewerOptions {
  readonly host: HostPaths;
  /** Where result files go, such as `state/tirion`. Never inside a worktree. */
  readonly resultFolder: string;
  readonly worktrees: Pick<Worktrees, "diff">;
  readonly model?: ReviewerModel;
  readonly limits?: TirionLimits;
  /** The crew's mask, for the ask lines read from the stream. */
  readonly mask?: Mask;
}

const counted = (count: number): string => `${count} ${count === 1 ? "reason" : "reasons"}`;

const VERDICT_CAUSE = {
  APPROVE: "the Reviewer approved the candidate",
  REQUEST_CHANGES: "the Reviewer refused the candidate",
  NEEDS_DISCUSSION: "the Reviewer answered NEEDS_DISCUSSION",
} as const;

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
    const { host, resultFolder, worktrees, model = REVIEWER_MODEL, limits = REVIEWER_TIRION_LIMITS, mask } = this.options;
    const { files, patch } = await worktrees.diff(context.worktree, commits.baseSha);
    const bytes = reviewDiffBytes(patch);
    if (bytes > MAX_REVIEW_DIFF_BYTES) {
      const cause = `the diff is ${bytes} bytes, over the Reviewer's limit of ${MAX_REVIEW_DIFF_BYTES}`;
      return { outcome: "undecided", reasons: [], cause, tokens: null, usdMicros: null };
    }
    const brief = buildReviewBrief({ jobKey: context.jobKey, ...commits, files, patch });
    const run = (this.runs.get(context.attemptId) ?? 0) + 1;
    this.runs.set(context.attemptId, run);
    const name = join(resultFolder, `${context.attemptId}-review-${run}`);
    const resultFile = `${name}.json`;
    const args = reviewerArgs({ worktree: context.worktree, resultFile, model, ...limits });
    const call = { args, stdin: brief, resultFile, streamFile: `${name}.jsonl`, timeoutSeconds: limits.timeoutSeconds };
    const result = await runTirion(context, host, { ...call, ...(mask === undefined ? {} : { mask }) });
    const { action, reason } = judgeRun(result, { crewStopped: context.signal.aborted });
    if (action === "fatal") throw new FatalError(`The Reviewer cannot run: ${reason}.`);
    const spent = { tokens: result.tokens, usdMicros: result.usdMicros ?? null };
    if (action === "model_unavailable") {
      const failed = result.failedMessage === undefined ? {} : { failedMessage: result.failedMessage };
      return { outcome: "model_unavailable", reasons: [], cause: `the Reviewer could not reach the model (${reason})`, ...spent, ...failed };
    }
    if (action === "park_denied") {
      return { outcome: "permission_denied", reasons: [asksText(result.deniedAsks)], cause: `the Reviewer was denied a permission: ${reason}`, ...spent };
    }
    if (action !== "continue") return { outcome: "undecided", reasons: [], cause: `the Reviewer ended with ${reason}`, ...spent };
    const answer = readReviewText(result.finalText);
    if (answer === undefined) return { outcome: "undecided", reasons: [], cause: "the Reviewer's answer is not one JSON object that matches the schema", ...spent };
    const outcome = answer.verdict === "APPROVE" ? "approved" : answer.verdict === "REQUEST_CHANGES" ? "refused" : "undecided";
    const cause = `${VERDICT_CAUSE[answer.verdict]} (${counted(answer.reasons.length)}, in the findings)`;
    return { outcome, reasons: answer.reasons, cause, ...spent };
  }
}
