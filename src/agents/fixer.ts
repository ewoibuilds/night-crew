import { judgeRun, type RunJudgement, type TirionResult } from "../adapters/tirion-result.js";
import { asksText } from "../adapters/tirion-stream.js";
import type { Finding } from "../domain/findings.js";
import type { WorktreeState } from "../adapters/types.js";
import { fixCommitMessage } from "../domain/job-key.js";
import { failedAttempt, parked, passed, returned, skipped, type StepResult } from "../domain/step-result.js";
import { modelRefusedJob, modelRefusedNote } from "../omega/model-outage.js";
import { FatalError } from "../domain/stop-reasons.js";
import type { JobRun } from "../omega/job-run.js";
import type { TokenSpend } from "../store/tokens.js";
import { limitText, MAX_EVIDENCE_BYTES } from "../util/limit-text.js";
import { buildBrief } from "./fixer-brief.js";

function briefFor({ job, attempt, services }: JobRun): string {
  const { attempts, findings } = services.store;
  // A discarded attempt never reached the model, so it has nothing to tell the next one.
  const earlier = attempts.ofJob(job.key).filter(({ number, status }) => number < attempt.number && status !== "discarded");
  return buildBrief(
    job,
    earlier.map((item) => ({ attempt: item, findings: findings.ofAttempt(item.id) })),
  );
}

const sameState = (a: WorktreeState | undefined, b: WorktreeState | undefined): boolean =>
  a !== undefined && a.headSha === b?.headSha && a.contentHash === b.contentHash;

interface BuilderRuns {
  /** The run whose answer counts. */
  readonly result: TirionResult;
  /** Every run, each with its own token count. */
  readonly spend: readonly TokenSpend[];
}

/**
 * The Fixer's own closing text, for the next attempt only: it reads findings inside an untrusted-data block. The text
 * can carry words planted in the repository or an issue, so it never goes to a note, the log or Slack.
 */
const closingText = ({ finalText }: TirionResult): Finding[] =>
  finalText.trim() === "" ? [] : [{ source: "fixer", text: `the Fixer's closing text: ${finalText.trim()}` }];

const judge = ({ services }: JobRun, result: TirionResult): RunJudgement =>
  judgeRun(result, { crewStopped: services.stop.cancel.aborted });

/** A lost connection is tried once more, but only when the first call left the worktree as it was. */
async function callBuilder(run: JobRun): Promise<BuilderRuns> {
  const { builder, worktrees } = run.services.adapters;
  const context = run.context("fixer", "fix");
  const brief = briefFor(run);
  const spendOf = (runs: readonly TirionResult[]): TokenSpend[] =>
    runs.map(({ tokens, usdMicros }) => ({ role: "fixer", attemptId: run.attempt.id, tokens, usdMicros: usdMicros ?? null }));
  const before = await worktrees.inspect(context.worktree);
  const first = await builder.fix(context, brief);
  if (judge(run, first).action !== "retry_once") return { result: first, spend: spendOf([first]) };
  if (!sameState(before, await worktrees.inspect(context.worktree))) return { result: first, spend: spendOf([first]) };
  const second = await builder.fix(context, brief);
  return { result: second, spend: spendOf([first, second]) };
}

export async function fix(run: JobRun): Promise<StepResult> {
  const { attempt, job, services } = run;
  if (run.attemptIsOver) return skipped(attempt.detail);
  const { worktrees } = services.adapters;
  const { result, spend } = await callBuilder(run);
  services.stop.cancel.throwIfAborted();
  const data = { attempt: attempt.number, session: result.sessionId, exit: result.exitCode, classification: result.classification };
  const { action, reason } = judge(run, result);
  if (action === "fatal") throw new FatalError(`The Fixer cannot run: ${services.mask(reason)}.`);
  if (action === "model_unavailable") {
    if (modelRefusedJob(services, job.key, attempt.number)) {
      const note = modelRefusedNote("Fixer", attempt.number);
      return parked("model_refused", note, { attempt: { id: attempt.id, status: "discarded", detail: note }, data });
    }
    // Tirion's text stays out of the note: only the run log keeps its masked, cut `failed` message.
    const note = `the Fixer could not reach the model (${reason}); attempt ${attempt.number} is discarded and the job waits for the model`;
    return returned(attempt.id, note, { role: "fixer", failed: result.failedMessage ?? null }, { data });
  }
  if (action === "park_denied") {
    const counts = { denied: result.permissionsDenied ?? null, tool_calls: result.toolCalls ?? null, tool_successes: result.toolSuccesses ?? null };
    return parked("permission_denied", `the Fixer was denied a permission: ${reason}; no retry tonight`, {
      attempt: { id: attempt.id, status: "failed", detail: reason },
      findings: [{ source: "fixer", text: asksText(result.deniedAsks) }, ...closingText(result)],
      data: { ...data, ...counts },
      spend,
    });
  }
  if (action === "hold_fixer_runs") {
    const note = `the Fixer was held: ${reason}; no new Fixer run starts tonight`;
    return parked("fixer_budget_cap", note, {
      attempt: { id: attempt.id, status: "stopped", detail: "Tirion's budget cap was reached" },
      hold: { what: "fixerRuns", note: reason },
      findings: closingText(result),
      data,
      spend,
    });
  }
  if (action !== "continue") return failedAttempt(attempt.id, `the Fixer ended with ${reason}`, closingText(result), { data, spend });
  const { files, patch } = await worktrees.diff(attempt.worktree, attempt.baseSha);
  if (files.length === 0) {
    return failedAttempt(attempt.id, "the Fixer changed nothing", [{ source: "guards", text: "nothing was changed" }], { data, spend });
  }
  const candidateSha = await worktrees.commit(attempt.worktree, fixCommitMessage(job.rule, job.file, job.key));
  const state = await worktrees.inspect(attempt.worktree);
  if (state?.headSha !== candidateSha) throw new Error("The worktree does not show the commit that was just made.");
  return passed(`attempt ${attempt.number} made a candidate`, {
    details: { candidateSha, fingerprint: state.contentHash },
    data: { ...data, attempt_id: attempt.id, sha: candidateSha },
    diff: { attemptId: attempt.id, patch: limitText(services.mask(patch), MAX_EVIDENCE_BYTES) },
    spend,
  });
}
