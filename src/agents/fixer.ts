import { crewAction, type TirionResult } from "../adapters/tirion-result.js";
import type { WorktreeState } from "../adapters/types.js";
import { pullRequestTitle } from "../domain/job-key.js";
import { failedAttempt, passed, skipped, type StepResult } from "../domain/step-result.js";
import { FatalError } from "../domain/stop-reasons.js";
import type { JobRun } from "../omega/job-run.js";
import type { TokenSpend } from "../store/tokens.js";
import { buildBrief } from "./fixer-brief.js";

function briefFor({ job, attempt, services }: JobRun): string {
  const { attempts, findings } = services.store;
  const earlier = attempts.ofJob(job.key).filter(({ number }) => number < attempt.number);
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

/** A lost connection is tried once more, but only when the first call left the worktree as it was. */
async function callBuilder(run: JobRun): Promise<BuilderRuns> {
  const { builder, worktrees } = run.services.adapters;
  const context = run.context("fixer", "fix");
  const brief = briefFor(run);
  const spendOf = (runs: readonly TirionResult[]): TokenSpend[] =>
    runs.map(({ tokens }) => ({ role: "fixer", attemptId: run.attempt.id, tokens }));
  const before = await worktrees.inspect(context.worktree);
  const first = await builder.fix(context, brief);
  if (crewAction(first.exitCode) !== "retry_once") return { result: first, spend: spendOf([first]) };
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
  const data = { attempt: attempt.number, session: result.sessionId, exit: result.exitCode };
  const action = crewAction(result.exitCode);
  if (action === "fatal") throw new FatalError(`The Fixer command is wrong: Tirion ended with exit code ${result.exitCode}.`);
  if (action !== "continue") {
    const note = `the Fixer ended with exit code ${result.exitCode} (${result.classification})`;
    return failedAttempt(attempt.id, note, [], { data, spend });
  }
  const { files } = await worktrees.diff(attempt.worktree, attempt.baseSha);
  if (files.length === 0) {
    return failedAttempt(attempt.id, "the Fixer changed nothing", [{ source: "guards", text: "nothing was changed" }], { data, spend });
  }
  const candidateSha = await worktrees.commit(attempt.worktree, pullRequestTitle(job.rule, job.key));
  const state = await worktrees.inspect(attempt.worktree);
  if (state?.headSha !== candidateSha) throw new Error("The worktree does not show the commit that was just made.");
  return passed(`attempt ${attempt.number} made a candidate`, {
    details: { candidateSha, fingerprint: state.contentHash },
    data: { ...data, sha: candidateSha },
    spend,
  });
}
