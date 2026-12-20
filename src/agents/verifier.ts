import { existsSync } from "node:fs";
import { isFlag, isPullRequest, isText, isTime } from "../adapters/ask.js";
import type { CheckRun, NewIssue } from "../adapters/types.js";
import { addedAndRemoved, changedLineCount, checkDiff } from "../domain/guards.js";
import { failedAttempt, parked, passed, skipped, type StepResult } from "../domain/step-result.js";
import { attemptContext } from "../omega/attempt-commands.js";
import type { JobRun } from "../omega/job-run.js";
import { postGateHandoff } from "../omega/pr-comments.js";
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
  // The checks that ran, in order, and how long each took, so the log shows what the verdict rests on. The decision
  // card reads them back by the attempt id, also after a restart.
  const { added, removed } = addedAndRemoved(diff.patch);
  const data = {
    attempt_id: attempt.id,
    diff_lines: changedLineCount(diff.patch),
    diff_files: diff.files.length,
    added_lines: added,
    removed_lines: removed,
    checks: checks.join(","),
    check_ms: checkMs.join(","),
  };
  if (green === true) return passed("the guards and the tests passed", { data, details: { diffLines: data.diff_lines } });
  return failedAttempt(attempt.id, `the ${check} check failed`, [{ source: "tests", text: `${check}: ${output}` }], { data });
}

const isNewIssues = (value: readonly NewIssue[]): boolean =>
  Array.isArray(value) &&
  value.every(
    (issue: Partial<NewIssue>) =>
      isText(issue?.rule) && typeof issue.message === "string" && (issue.line === undefined || (Number.isInteger(issue.line) && issue.line >= 1)),
  );

/** The open issues new on the candidate's branch in the job's file. No answer parks the job, as the gate read does. */
const readNewIssues = (run: JobRun): Promise<readonly NewIssue[]> =>
  askAdapter(run.services, {
    what: "the new issues in the file",
    call: () => run.services.adapters.gate.newIssues(run.branch, run.job.file),
    accept: isNewIssues,
    park: "gate_unavailable",
  });

/**
 * The push started the analysis in the fork's CI. This only waits for its result. A gate that is OK is not enough: the
 * fix must also leave no new SonarQube issue in its file, or the issue it fixed is only traded for another.
 */
export async function analyse(run: JobRun): Promise<StepResult> {
  const { attempt, job, services } = run;
  if (run.attemptIsOver) return skipped(attempt.detail);
  const { verdict, reading } = await waitForGate(services, run.gateTarget);
  if (verdict === "ok") {
    const found = await readNewIssues(run);
    if (found.length === 0) return passed("the gate is OK for the candidate");
    // Each finding names the rule and the place, so the next candidate sees exactly what to avoid.
    const findings = found.map(({ rule, line, message }) => ({
      source: "sonarqube" as const,
      text: services.mask(`${rule} at ${job.file}${line === undefined ? "" : `:${line}`}: ${message}`),
    }));
    return failedAttempt(attempt.id, `the fix leaves a new SonarQube issue in ${job.file}`, findings);
  }
  if (verdict === "unavailable") return parked("gate_unavailable", "there is no complete analysis of the candidate");
  const status = reading?.status ?? "unknown";
  const texts = reading === undefined || reading.problems.length === 0 ? [`the gate is ${status}`] : reading.problems;
  return failedAttempt(attempt.id, `the gate is ${status}`, texts.map((text) => ({ source: "sonarqube", text })));
}

export async function gate(run: JobRun): Promise<StepResult> {
  const { gateTarget, services } = run;
  const { verdict, reading } = await waitForGate(services, gateTarget);
  // The decision card names the gate status and the commit it was read on.
  const data = { attempt_id: run.attempt.id, gate_status: reading?.status ?? "unknown", sha: gateTarget.sha };
  if (verdict === "ok") return passed("the gate is still OK for the candidate", { data });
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
  // GitHub made this commit, so its committer date is GitHub's time of the update. Checks count only from then on.
  const checksSince = await worktrees.committedAt(head);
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
    const data = { checks: checks.join(","), check_ms: checkMs.join(","), tested_sha: head, tested_main_sha: main, checks_since: checksSince };
    if (green !== true) {
      const findings = [{ source: "tests" as const, text: `${check}: ${output}` }];
      return parked("retest_failed", `the ${check} check failed on the updated head ${head}`, { data, findings, findingsAttemptId: attempt.id });
    }
    return passed(`the updated head ${head} passed the guards and the tests`, {
      data: { ...data, updated: true },
      details: { candidateSha: head, baseSha: main, checksSince, diffLines: changedLineCount(diff.patch) },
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
  /** The checks of main's head as `app/name`, each waited for on the tested head. */
  readonly checks: readonly string[];
  readonly problem?: string;
}

/** A run counts for an expected check only when it started at or after `at`, a time on GitHub's clock. */
export interface ChecksSince {
  readonly at: string;
  /** What happened at `at`, for the note. */
  readonly after: "the pull request opened" | "the branch was updated";
}

/** Two apps can name a check the same, so a check is the app and the name together. */
interface ExpectedCheck {
  readonly app: string;
  readonly name: string;
}

const pairOf = ({ app, name }: ExpectedCheck): string => `${app}/${name}`;

const isRunOf =
  (check: ExpectedCheck) =>
  (run: CheckRun): boolean =>
    run.app === check.app && run.name === check.name;

const runKey = ({ app, name, status, conclusion, createdAt }: CheckRun): string => JSON.stringify([app, name, createdAt, status, conclusion]);

function expectedChecks(runs: readonly CheckRun[]): ExpectedCheck[] {
  const pairs = new Map(runs.map(({ app, name }) => [pairOf({ app, name }), { app, name }]));
  return [...pairs.keys()].sort((a, b) => a.localeCompare(b)).map((key) => pairs.get(key) as ExpectedCheck);
}

/** The note for a list that does not pass yet, or undefined when it passes. A failed run is found before this. */
function notYet(runs: readonly CheckRun[], expected: readonly ExpectedCheck[], since: ChecksSince): string | undefined {
  const never = expected.find((check) => !runs.some(isRunOf(check)));
  if (never !== undefined) return `the check ${nameOf(never.name)} never appeared on the tested head`;
  const from = Date.parse(since.at);
  const old = expected.find((check) => !runs.some((run) => isRunOf(check)(run) && Date.parse(run.createdAt) >= from));
  if (old !== undefined) return `the check ${nameOf(old.name)} has no run started after ${since.after}`;
  const running = runs.find(({ status }) => status !== "completed");
  return running === undefined ? undefined : `the check ${nameOf(running.name)} did not finish in time`;
}

/** The first run that appeared or changed between two lists, or else one that went away. */
function changedRun(before: readonly CheckRun[], after: readonly CheckRun[]): string {
  const [was, now] = [new Set(before.map(runKey)), new Set(after.map(runKey))];
  return after.find((run) => !was.has(runKey(run)))?.name ?? before.find((run) => !now.has(runKey(run)))?.name ?? "";
}

const sameRuns = (before: readonly CheckRun[], after: readonly CheckRun[]): boolean =>
  JSON.stringify(before.map(runKey).sort((a, b) => a.localeCompare(b))) === JSON.stringify(after.map(runKey).sort((a, b) => a.localeCompare(b)));

/**
 * The checks to wait for are the (app, name) pairs main's head has, read from GitHub. Each needs a completed run on the
 * tested head that started at or after `since`, and every run on it, expected or not, must finish with a passing
 * conclusion. A run GitHub has not created yet is in no list, so a list that passes is read again after
 * `checksSettleMs`, and only a list that is the same then passes. Ends at the deadline.
 */
export async function waitForChecks(services: CrewServices, sha: string, since: ChecksSince, deadline: number): Promise<ChecksAnswer> {
  const { adapters, limits, stop } = services;
  const { clock } = adapters;
  const expected = expectedChecks(await readChecks(services, await readMain(services)));
  const checks = expected.map(pairOf);
  if (expected.length === 0) return { checks, problem: "main's head has no check runs, so the crew cannot tell which checks to wait for" };
  let passedBefore: readonly CheckRun[] | undefined;
  for (;;) {
    const runs = await readChecks(services, sha);
    const failed = runs.find(({ status, conclusion }) => status === "completed" && !PASSING_CONCLUSIONS.has(conclusion ?? ""));
    if (failed !== undefined) return { checks, problem: `the check ${nameOf(failed.name)} ended ${failed.conclusion ?? "without a conclusion"}` };
    const open = notYet(runs, expected, since);
    const now = clock.monoMs();
    if (open === undefined) {
      if (passedBefore !== undefined && sameRuns(passedBefore, runs)) return { checks };
      if (passedBefore !== undefined && now >= deadline) return { checks, problem: `the check ${nameOf(changedRun(passedBefore, runs))} did not finish in time` };
      passedBefore = runs;
      await clock.sleep(Math.max(0, Math.min(limits.checksSettleMs, deadline - now)), stop.cancel);
      continue;
    }
    passedBefore = undefined;
    if (now >= deadline) return { checks, problem: open };
    await clock.sleep(limits.gatePollMs, stop.cancel);
  }
}

/** The later of when GitHub opened the pull request and when GitHub made the updated head. Both are GitHub's clock. */
async function checksSince(run: JobRun): Promise<ChecksSince> {
  const { services } = run;
  const { createdAt } = await askAdapter(services, {
    what: "the pull request",
    call: () => services.adapters.codeHost.pullRequest(run.prNumber),
    accept: isPullRequest,
  });
  const updated = run.job.checksSince;
  if (updated !== null && Date.parse(updated) >= Date.parse(createdAt)) return { at: updated, after: "the branch was updated" };
  return { at: createdAt, after: "the pull request opened" };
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
  // Best effort: the Supervisor's comment on the pull request never changes what this step decides.
  if (verdict !== "unavailable") await postGateHandoff(run, verdict === "ok");
  if (verdict !== "ok") {
    // A moved head is the first reason. Otherwise the gate's, even when it turned OK since.
    const refusal = await checkMerge(run);
    if (refusal !== undefined && refusal.reason !== "main_moved") return parked(refusal.reason, refusal.note, { data: waited });
    if (verdict === "unavailable") return parked("gate_unavailable", "there is no complete analysis of the tested head", { data: waited });
    return parked("gate_not_ok", `the gate is ${reading?.status ?? "unknown"}`, { data: waited });
  }
  const since = await checksSince(run);
  const { checks, problem } = await waitForChecks(services, run.candidateSha, since, startedAt + services.limits.gateTimeoutMs);
  const data = { ...waited, checks: checks.join(","), checks_since: since.at, checks_wait_ms: clock.monoMs() - startedAt - gateWaitMs };
  if (problem !== undefined) return parked("checks_not_ok", problem, { data });
  const refusal = await checkMerge(run);
  if (refusal !== undefined && refusal.reason !== "main_moved") return parked(refusal.reason, refusal.note, { data });
  const note = refusal === undefined ? "the head, the gate, every check and main are as tested" : `the gate and every check passed; ${refusal.note}`;
  return passed(note, { data });
}

export const isVerdict = (value: { readonly approved?: unknown }): boolean => isFlag(value?.approved);
