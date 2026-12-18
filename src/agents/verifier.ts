import { existsSync } from "node:fs";
import { isFlag, isText, isTime } from "../adapters/ask.js";
import type { CheckRun } from "../adapters/types.js";
import { checkDiff } from "../domain/guards.js";
import { failedAttempt, parked, passed, skipped, type StepResult } from "../domain/step-result.js";
import { attemptContext } from "../omega/attempt-commands.js";
import type { JobRun } from "../omega/job-run.js";
import { waitForGate } from "../omega/read-gate.js";
import { askAdapter, type CrewServices } from "../omega/services.js";
import { checkMerge } from "../omega/side-effects.js";
import { retestName, retestWorktree } from "../omega/tidy-worktrees.js";
import { limitText } from "../util/limit-text.js";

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

const readMain = (services: CrewServices): Promise<string> =>
  askAdapter(services, { what: "the head of main", call: () => services.adapters.codeHost.mainHead(), accept: isText });

/**
 * The updated head is a new commit, so it is tested again: in a fresh worktree, with the guards and the Verifier's
 * checks. It must be exactly a merge of main into the tested head, as GitHub makes it.
 */
export async function retest(run: JobRun): Promise<StepResult> {
  const { services, job, attempt } = run;
  const { worktrees, tests } = services.adapters;
  const update = services.store.intents.find(job.key, "update_branch", run.candidateSha);
  const head = update?.result;
  if (update === undefined || head === null || head === undefined || head.startsWith("refused")) return skipped("no update was needed");
  const fetched = await worktrees.fetchBranch(run.branch);
  if (fetched !== head) return parked("head_changed", `the branch is at ${fetched}, not at the updated ${head}`);
  const parents = await worktrees.parents(head);
  const [tested, main] = parents;
  const mains = new Set([update.mainSha, main === update.mainSha ? undefined : await readMain(services)]);
  if (parents.length !== 2 || tested !== run.candidateSha || main === undefined || !mains.has(main)) {
    return parked("head_changed", `the updated head ${head} is not a merge of main into the tested ${run.candidateSha}`);
  }
  const worktree = retestWorktree(services, attempt, update);
  if (existsSync(worktree)) await worktrees.remove(worktree);
  await worktrees.create(worktree, head);
  try {
    const diff = await worktrees.diff(worktree, main);
    const problems = checkDiff(diff, { allowedFile: job.file, maxDiffLines: services.limits.maxDiffLines, mask: services.mask });
    if (problems.length > 0) {
      const findings = problems.map((text) => ({ source: "guards" as const, text }));
      return parked("retest_failed", `the guards refused the updated head ${head}`, { findings, findingsAttemptId: attempt.id });
    }
    // The commands still belong to the attempt; the checks get a name of their own, so their scratch folder is fresh.
    const context = { ...attemptContext(services, { ...attempt, worktree }, "verifier", "retest"), attemptId: retestName(attempt, update) };
    const { passed: green, check, output, checks, checkMs } = await tests.run(context, { baseSha: main, files: diff.files });
    const data = { checks: checks.join(","), check_ms: checkMs.join(","), tested_sha: head, tested_main_sha: main };
    if (green !== true) {
      const findings = [{ source: "tests" as const, text: `${check}: ${output}` }];
      return parked("retest_failed", `the ${check} check failed on the updated head ${head}`, { data, findings, findingsAttemptId: attempt.id });
    }
    return passed(`the updated head ${head} passed the guards and the tests`, {
      data: { ...data, updated: true },
      details: { candidateSha: head, baseSha: main },
    });
  } finally {
    await worktrees.remove(worktree);
  }
}

/** A finished check run counts as passed only with one of these. */
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

/** GitHub names checks; the crew only quotes a name, cut short, inside its own sentence. */
const nameOf = (name: string): string => JSON.stringify(limitText(name, 100));

function isCheckRuns(value: readonly CheckRun[]): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (run: Partial<CheckRun>) =>
        isText(run?.name) &&
        isText(run?.status) &&
        (run.conclusion === null || typeof run.conclusion === "string") &&
        isText(run.app) &&
        isTime(run.createdAt),
    )
  );
}

const readChecks = (services: CrewServices, sha: string): Promise<readonly CheckRun[]> =>
  askAdapter(services, { what: "the check runs", call: () => services.adapters.codeHost.checkRuns(sha), accept: isCheckRuns });

export interface ChecksAnswer {
  /** The names of main's head, each waited for on the tested head. */
  readonly names: readonly string[];
  readonly problem?: string;
}

/**
 * The checks to wait for are the ones main's head has, read from GitHub. A check that has not started is missing from
 * any single list, so the list is read again until each expected name has finished on the tested head, and every run
 * on it, expected or not, finished with a passing conclusion. Ends at the deadline.
 */
export async function waitForChecks(services: CrewServices, sha: string, deadline: number): Promise<ChecksAnswer> {
  const { adapters, limits, stop } = services;
  const names = [...new Set((await readChecks(services, await readMain(services))).map(({ name }) => name))].sort();
  if (names.length === 0) return { names, problem: "main's head has no check runs, so the crew cannot tell which checks to wait for" };
  for (;;) {
    const runs = await readChecks(services, sha);
    const failed = runs.find(({ status, conclusion }) => status === "completed" && !PASSING_CONCLUSIONS.has(conclusion ?? ""));
    if (failed !== undefined) return { names, problem: `the check ${nameOf(failed.name)} ended ${failed.conclusion ?? "without a conclusion"}` };
    const missing = names.filter((name) => !runs.some((item) => item.name === name));
    const running = runs.filter(({ status }) => status !== "completed").map(({ name }) => name);
    if (missing.length === 0 && running.length === 0) return { names };
    if (adapters.clock.monoMs() >= deadline) {
      const [never] = missing;
      if (never !== undefined) return { names, problem: `the check ${nameOf(never)} never appeared on the tested head` };
      return { names, problem: `the check ${nameOf(running[0] ?? "")} did not finish in time` };
    }
    await adapters.clock.sleep(limits.gatePollMs, stop.cancel);
  }
}

/**
 * Waits for the gate on the exact tested head, then for every check on it, within one gate timeout. Then the head, the
 * gate and main are read once more. When only main moved, the merge finds it out and the branch is updated again.
 */
export async function mergeCheck(run: JobRun): Promise<StepResult> {
  const { services } = run;
  const { clock } = services.adapters;
  const startedAt = clock.monoMs();
  const { verdict, reading } = await waitForGate(services, run.gateTarget);
  const gateWaitMs = clock.monoMs() - startedAt;
  const waited = { gate_wait_ms: gateWaitMs, tested_sha: run.candidateSha };
  if (verdict !== "ok") {
    // A moved head is the first reason. Otherwise the gate's, even when it turned OK since.
    const refusal = await checkMerge(run);
    if (refusal !== undefined && refusal.reason !== "main_moved") return parked(refusal.reason, refusal.note, { data: waited });
    if (verdict === "unavailable") return parked("gate_unavailable", "there is no complete analysis of the tested head", { data: waited });
    return parked("gate_not_ok", `the gate is ${reading?.status ?? "unknown"}`, { data: waited });
  }
  const { names, problem } = await waitForChecks(services, run.candidateSha, startedAt + services.limits.gateTimeoutMs);
  const data = { ...waited, checks: names.join(","), checks_wait_ms: clock.monoMs() - startedAt - gateWaitMs };
  if (problem !== undefined) return parked("checks_not_ok", problem, { data });
  const refusal = await checkMerge(run);
  if (refusal !== undefined && refusal.reason !== "main_moved") return parked(refusal.reason, refusal.note, { data });
  const note = refusal === undefined ? "the head, the gate, every check and main are as tested" : `the gate and every check passed; ${refusal.note}`;
  return passed(note, { data });
}

export const isVerdict = (value: { readonly approved?: unknown }): boolean => isFlag(value?.approved);
