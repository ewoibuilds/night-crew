import { once } from "node:events";
import { isFlag, isText, NoAnswerError, orMissing } from "../adapters/ask.js";
import { createAttemptId } from "../domain/attempt-id.js";
import { COVERED_NOTE } from "../domain/job-key.js";
import { coveringJob } from "../omega/issue-cover.js";
import { autonomyOfJob, autonomyReason } from "../config/autonomy.js";
import { held, parked, passed, skipped, type StepResult } from "../domain/step-result.js";
import { HOLD_MERGES_NOTE, holdMergesIsOn } from "../process/hold-merges.js";
import { noteSwitches } from "../process/switches.js";
import { settleAttempt } from "../omega/attempt-commands.js";
import type { JobRun } from "../omega/job-run.js";
import { checkMainAfterMerge } from "../omega/main-gate.js";
import { postReviewHandoff } from "../omega/pr-comments.js";
import { usedUpLimits } from "../omega/rounds.js";
import { askAdapter, timeOf, type CrewServices } from "../omega/services.js";
import { resolveIntent, settle, sideEffect } from "../omega/side-effects.js";
import type { Intent } from "../store/intents.js";
import { MAX_ATTEMPTS, usesAnAttempt, type Attempt } from "../store/attempts.js";
import type { Job } from "../store/jobs.js";
import { safePath } from "../util/safe-path.js";

/** Returns why the job has lost its reason to exist, or undefined when it still has one. */
export async function whyObsolete(services: CrewServices, job: Job): Promise<string | undefined> {
  const { issues, worktrees } = services.adapters;
  const open = await askAdapter(services, { what: "the issue", call: () => issues.isOpen(job.issueKey), accept: isFlag });
  if (!open) return "the issue is no longer open";
  const hash = await askAdapter(services, {
    what: "the file on main",
    call: () => worktrees.mainFileHash(job.file),
    accept: orMissing(isText),
  });
  return hash === job.fileHash ? undefined : "the file changed on main since the issue was found";
}

/** Removes attempts that got a worktree and never started. They do not count. */
export async function discardUnstarted(services: CrewServices, job: Job, keep?: string): Promise<void> {
  const { attempts } = services.store;
  for (const attempt of attempts.ofJob(job.key)) {
    if (attempt.status !== "ready" || attempt.id === keep) continue;
    await services.adapters.worktrees.remove(attempt.worktree);
    attempts.discard(attempt.id);
  }
}

/** The first candidate starts from main's head. The second starts from the first one's base, so both answer the same code. */
async function baseOf(services: CrewServices, job: Job): Promise<string> {
  // A discarded attempt never reached the model, so its base binds no later candidate.
  const first = services.store.attempts.ofJob(job.key).find(({ status }) => status !== "discarded");
  if (first !== undefined) return first.baseSha;
  return askAdapter(services, {
    what: "the head of main",
    call: () => services.adapters.codeHost.mainHead(),
    accept: isText,
  });
}

async function newAttempt({ services, job }: JobRun): Promise<Attempt> {
  const { store, adapters, folders } = services;
  await discardUnstarted(services, job);
  const baseSha = await baseOf(services, job);
  const id = createAttemptId();
  const worktree = safePath(folders.worktrees, id);
  const number = store.attempts.ofJob(job.key).length + 1;
  store.attempts.add({ id, jobKey: job.key, number, worktree, baseSha }, timeOf(services));
  await adapters.worktrees.create(worktree, baseSha);
  const attempt = store.attempts.get(id);
  if (attempt === undefined) throw new Error("The attempt was not saved.");
  return attempt;
}

export async function lease({ services, job }: JobRun): Promise<StepResult> {
  await discardUnstarted(services, job);
  const obsolete = await whyObsolete(services, job);
  return obsolete === undefined ? passed("the job is leased") : { ...passed(obsolete), result: "superseded" };
}

export async function worktree(run: JobRun): Promise<StepResult> {
  const attempt = await newAttempt(run);
  return passed("the worktree is ready", { details: { attemptId: attempt.id, baseSha: attempt.baseSha } });
}

export async function beginAttempt(run: JobRun): Promise<StepResult> {
  let { attempt } = run;
  if (attempt.status !== "ready") {
    await settleAttempt(run.services, attempt);
    attempt = await newAttempt(run);
  }
  return passed(`attempt ${attempt.number} begins`, {
    data: { candidate: attempt.number, candidates: MAX_ATTEMPTS },
    details: { attemptId: attempt.id, baseSha: attempt.baseSha, candidateSha: null, fingerprint: null, behaviour: null, checksSince: null },
    attempt: { id: attempt.id, status: "running", detail: "" },
  });
}

export async function decide(run: JobRun): Promise<StepResult> {
  const { attempt, job, services } = run;
  if (!run.attemptIsOver) return passed("every check passed");
  const used = services.store.attempts.ofJob(job.key).filter(({ status }) => usesAnAttempt(status)).length;
  const data = { candidate: attempt.number, candidate_failed: attempt.detail, attempt_id: attempt.id, candidate_sha: job.candidateSha };
  if (used >= MAX_ATTEMPTS) return parked("attempts_exhausted", `all ${used} attempts failed, the last one because ${attempt.detail}`, { data });
  const failed = `candidate ${attempt.number} failed because ${attempt.detail}`;
  // A second candidate is one more Fixer run, so it starts only while the night's Fixer runs allow one.
  if (usedUpLimits(services).some(({ limit }) => limit === "fixerRuns")) {
    return parked("fixer_runs_used", `${failed}; no Fixer run is left tonight`, { data });
  }
  return { ...passed(`${failed}; candidate ${attempt.number + 1} of ${MAX_ATTEMPTS} starts from the same base`, { data }), again: true };
}

export const DRY_RUN_NOTE = "dry run: stopped before the push";

/**
 * A dry run ends here: the crew stops at once, as when a stop's grace time is over, so the step decides nothing and
 * the job keeps its checkpoint before the push. No intent is written, and nothing is sent.
 */
async function stopDryRun(run: JobRun): Promise<never> {
  const { journal, stop } = run.services;
  journal.write({ jobId: run.job.key, agent: "supervisor", event: "dry_run.stopped", result: DRY_RUN_NOTE, data: { sha: run.candidateSha } });
  journal.flush();
  stop.ask({ reason: "operator_stop", note: DRY_RUN_NOTE }, 0);
  if (!stop.cancel.aborted) await once(stop.cancel, "abort");
  stop.cancel.throwIfAborted();
  throw new Error("The dry run was not stopped.");
}

/** Best effort: a branch GitHub does not delete stays, and the job still ends. True when GitHub answered. */
async function deleteBranch(services: CrewServices, branch: string): Promise<boolean> {
  try {
    await askAdapter(services, { what: "the deletion of the branch", call: () => services.adapters.codeHost.deleteBranch(branch), accept: () => true });
    return true;
  } catch (error) {
    if (error instanceof NoAnswerError) return false;
    throw error;
  }
}

/**
 * Another job's open pull request, or one merged in the last day, already covers this job's issue: the job ends
 * SUPERSEDED and nothing of it is pushed or opened. A branch it already pushed is deleted; its worktree goes with the
 * next tidy, as every finished job's does.
 */
async function supersededByCover(run: JobRun, pushed: boolean): Promise<StepResult | undefined> {
  const { services, job, branch } = run;
  const cover = await coveringJob(services, job.issueKey, job.key);
  if (cover === undefined) return undefined;
  const onFork = pushed || services.store.intents.ofJob(job.key, "push").length > 0;
  const deleted = onFork ? await deleteBranch(services, branch) : false;
  const data = { covered_by: cover.job.key, pr: cover.prNumber, ...(cover.asked === undefined ? {} : { github: cover.asked }), branch_deleted: deleted };
  return { ...passed(COVERED_NOTE, { data }), result: "superseded" };
}

/** Pushes the candidate to its attempt branch. The push starts the analysis in the fork's CI. */
export async function push(run: JobRun): Promise<StepResult> {
  if (run.attemptIsOver) return skipped(run.attempt.detail);
  const covered = await supersededByCover(run, false);
  if (covered !== undefined) return covered;
  if (run.services.dryRun) return stopDryRun(run);
  const settled = await settle(run, sideEffect(run, "push"));
  if ("refused" in settled) return parked(settled.refused.reason, settled.refused.note);
  return passed("the branch holds the candidate");
}

export async function openPr(run: JobRun): Promise<StepResult> {
  // A pull request already opened for this job (a crash after the call) is settled as before, never superseded.
  const opened = run.services.store.intents.find(run.job.key, "open_pr", run.candidateSha);
  const covered = opened === undefined ? await supersededByCover(run, true) : undefined;
  if (covered !== undefined) return covered;
  const settled = await settle(run, sideEffect(run, "open_pr"));
  if ("refused" in settled) return parked(settled.refused.reason, settled.refused.note);
  // Best effort: the comment never changes what this step decides.
  await postReviewHandoff(run, Number(settled.done));
  return passed(`pull request ${settled.done} is open`, { details: { prNumber: Number(settled.done) } });
}

/** How often a job may reach the merge: the first time, and after each update when main moved again. */
export const MERGE_PASSES = 3;

/** The updates GitHub made to the job's branch. A refused one parked the job. */
const updatesOf = ({ services, job }: JobRun): number =>
  services.store.intents.ofJob(job.key, "update_branch").filter(({ result }) => result !== null && !result.startsWith("refused")).length;

/**
 * Why the job must not merge now, or undefined when it may. A pr-only job is held by its policy. Otherwise the merge
 * switch is read again, so a switch turned on during the night holds the next merge.
 */
export function whyHeld({ services, job }: Pick<JobRun, "services" | "job">): StepResult | undefined {
  // Logging only: a STOP or HOLD_MERGES file that came or went since the last line is written to the log.
  noteSwitches(services.journal, services.folders.state, "changed");
  const { kind, mode } = autonomyOfJob(job, services.autonomy);
  const data = { kind, mode };
  if (mode !== "automerge") return held("policy", `held for a person by policy: ${autonomyReason(job, services.autonomy)}`, { data });
  if (holdMergesIsOn(services.folders.state)) return held("switch", HOLD_MERGES_NOTE, { data });
  return undefined;
}

/**
 * Before the merge, the branch must hold the head of main. When main moved since the head was tested, GitHub merges
 * main into the branch, only while the branch is still at the tested head. The new head is then tested again.
 *
 * A job that must not merge is held here, before any update of its branch. An update that already started is finished
 * first, and the merge reads the switch again.
 */
export async function update(run: JobRun): Promise<StepResult> {
  const { services, job } = run;
  const { codeHost } = services.adapters;
  const started = services.store.intents.find(job.key, "update_branch", run.candidateSha);
  const hold = started === undefined ? whyHeld(run) : undefined;
  if (hold !== undefined) return hold;
  const main = await askAdapter(services, { what: "the head of main", call: () => codeHost.mainHead(), accept: isText });
  if (started === undefined && main === run.baseSha) {
    return passed("the branch is based on the head of main", { data: { update: false, main_sha: main } });
  }
  const settled = await settle(run, sideEffect(run, "update_branch", main));
  if ("refused" in settled) return parked(settled.refused.reason, settled.refused.note);
  return passed(`the branch was updated with main ${main}, its head is now ${settled.done}`, {
    data: { update: true, main_sha: main, head_sha: settled.done },
  });
}

/**
 * A merge intent without a result: a stop came between the intent and GitHub's answer, so the merge may have happened.
 * When the job must not merge now (the switch, which the crew also turns on when main's gate is red, or the policy),
 * GitHub is asked first. A merged pull request stays merged and is settled as before; one that is still open is not
 * merged: the intent is resolved as refused and the job is held for a person.
 */
async function holdStartedMerge(run: JobRun, intent: Intent): Promise<StepResult | undefined> {
  const hold = whyHeld(run);
  if (hold === undefined) return undefined;
  const seen = await sideEffect(run, "merge").look();
  if (seen.kind !== "not_done") return undefined;
  resolveIntent(run, intent, `refused: held by ${hold.heldBy ?? "the switch"}`);
  return hold;
}

/**
 * Merges only the tested head. When GitHub answers that the head or main moved, nothing is merged and the job goes
 * back to `update`, which updates the branch again or parks the job.
 *
 * The switch is read again just before the merge, even when a merge intent was saved before a crash: a pull request
 * that is already merged is settled, one that is not is held. Only a merge that has not started uses no merge from
 * the cap.
 *
 * After the merge, main's gate is read for the merge commit. When it is not OK, the crew turns `state/HOLD_MERGES` on,
 * so every later job is held for a person. A crash while it waits comes back here, and the check runs again.
 */
export async function merge(run: JobRun): Promise<StepResult> {
  const { services, prNumber, job } = run;
  const testedSha = run.candidateSha;
  const intent = services.store.intents.find(job.key, "merge", testedSha);
  const hold = intent === undefined ? whyHeld(run) : intent.result === null ? await holdStartedMerge(run, intent) : undefined;
  if (hold !== undefined) return { ...hold, data: { ...hold.data, tested_sha: testedSha } };
  const settled = await settle(run, sideEffect(run, "merge"));
  if ("refused" in settled) {
    const { reason, note } = settled.refused;
    if (reason !== "main_moved" && reason !== "head_changed") return parked(reason, note);
    const passes = updatesOf(run) + 1;
    if (passes >= MERGE_PASSES) return parked(reason, `${note}; it moved again after ${passes - 1} update(s)`);
    return { ...skipped(`nothing was merged because ${note}; the branch is updated again`), again: true, data: { tested_sha: testedSha } };
  }
  const mergedSha = await askAdapter(services, {
    what: "the merge commit",
    call: () => services.adapters.codeHost.mergeCommit(prNumber),
    accept: orMissing(isText),
  });
  const updates = updatesOf(run);
  const main = await checkMainAfterMerge(services, { jobKey: job.key, prNumber, mergedSha });
  return passed(`pull request ${prNumber} is merged`, {
    data: { tested_sha: testedSha, merged_sha: mergedSha ?? null, updated: updates > 0, updates, main_gate: main.verdict, merges_held: main.held },
  });
}
