import { isFlag } from "../adapters/ask.js";
import { checkDiff } from "../domain/guards.js";
import { failedAttempt, parked, passed, skipped, type StepResult } from "../domain/step-result.js";
import type { JobRun } from "../omega/job-run.js";
import { waitForGate } from "../omega/read-gate.js";
import { checkMerge } from "../omega/side-effects.js";

/** True when the worktree still holds exactly the candidate that was saved. */
export async function candidateIsUnchanged({ job, attempt, services }: JobRun): Promise<boolean> {
  const state = await services.adapters.worktrees.inspect(attempt.worktree);
  return state !== undefined && state.headSha === job.candidateSha && state.contentHash === job.fingerprint;
}

export async function fingerprint(run: JobRun): Promise<StepResult> {
  if (run.attemptIsOver) return skipped(run.attempt.detail);
  if (await candidateIsUnchanged(run)) return passed("the candidate is what the Fixer committed");
  const text = "the worktree changed after the candidate was committed";
  return failedAttempt(run.attempt.id, text, [{ source: "guards", text }]);
}

export async function verify(run: JobRun): Promise<StepResult> {
  const { attempt, job, services } = run;
  if (run.attemptIsOver) return skipped(attempt.detail);
  const { worktrees, tests } = services.adapters;
  const diff = await worktrees.diff(attempt.worktree, attempt.baseSha);
  const problems = checkDiff(diff, {
    allowedFile: job.file,
    maxDiffLines: services.limits.maxDiffLines,
    mask: services.mask,
  });
  if (problems.length > 0) {
    return failedAttempt(attempt.id, "the guards refused the diff", problems.map((text) => ({ source: "guards", text })));
  }
  const change = { baseSha: attempt.baseSha, files: diff.files };
  const { passed: green, check, output, checks, checkMs } = await tests.run(run.context("verifier", "verify"), change);
  // The checks that ran, in order, and how long each took, so the log shows what the verdict rests on.
  const data = { checks: checks.join(","), check_ms: checkMs.join(",") };
  if (green === true) return passed("the guards and the tests passed", { data });
  return failedAttempt(attempt.id, `the ${check} check failed`, [{ source: "tests", text: `${check}: ${output}` }], { data });
}

/** The push started the analysis in the fork's CI. This only waits for its result. */
export async function analyse(run: JobRun): Promise<StepResult> {
  const { attempt, services } = run;
  if (run.attemptIsOver) return skipped(attempt.detail);
  const { verdict, reading } = await waitForGate(services, run.gateTarget);
  if (verdict === "ok") return passed("the gate is OK for the candidate");
  if (verdict === "unavailable") return parked("gate_unavailable", "there is no complete analysis of the candidate");
  const status = reading?.status ?? "unknown";
  const texts = reading === undefined || reading.problems.length === 0 ? [`the gate is ${status}`] : reading.problems;
  return failedAttempt(attempt.id, `the gate is ${status}`, texts.map((text) => ({ source: "sonarqube", text })));
}

export async function gate({ gateTarget, services }: JobRun): Promise<StepResult> {
  const { verdict, reading } = await waitForGate(services, gateTarget);
  if (verdict === "ok") return passed("the gate is still OK for the candidate");
  if (verdict === "unavailable") return parked("gate_unavailable", "there is no complete analysis of the candidate");
  return parked("gate_not_ok", `the gate is now ${reading?.status ?? "unknown"}`);
}

export async function mergeCheck(run: JobRun): Promise<StepResult> {
  const refusal = await checkMerge(run);
  if (refusal !== undefined) return parked(refusal.reason, refusal.note);
  return passed("the head, the gate and main are as verified");
}

export const isVerdict = (value: { readonly approved?: unknown }): boolean => isFlag(value?.approved);
