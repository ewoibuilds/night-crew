import { NoAnswerError } from "../adapters/ask.js";
import { discardUnstarted } from "../agents/supervisor.js";
import { autonomyOfJob } from "../config/autonomy.js";
import { candidateIsUnchanged } from "../agents/verifier.js";
import { isActive } from "../domain/states.js";
import { isAttemptOver } from "../store/attempts.js";
import { failedAttempt, passed } from "../domain/step-result.js";
import { asJobStep, canContinueWith } from "../domain/steps.js";
import { JobRun } from "../omega/job-run.js";
import { currentWorkflowHash } from "../omega/job-workflow.js";
import { waitForGate } from "../omega/read-gate.js";
import { parkJob, saveUpdate } from "../omega/save-step.js";
import type { CrewServices } from "../omega/services.js";
import { checkMerge } from "../omega/side-effects.js";
import type { Job } from "../store/jobs.js";
import { limitText, MAX_EVIDENCE_BYTES } from "../util/limit-text.js";

const MAX_CRASHES = 2;

const mergeIsDone = ({ store }: CrewServices, job: Job): boolean =>
  job.candidateSha !== null && store.intents.find(job.key, "merge", job.candidateSha)?.result === job.candidateSha;

async function countCrash(services: CrewServices, job: Job): Promise<Job> {
  const crashes = job.crashes + 1;
  const note = `the crew crashed ${crashes} time(s) on this job`;
  const quarantine = crashes >= MAX_CRASHES && !mergeIsDone(services, job);
  return saveUpdate(services, {
    job,
    actor: "supervisor",
    result: passed(note, { details: { crashes } }),
    ...(quarantine ? { to: "QUARANTINED" } : {}),
  });
}

/** Returns why the saved checkpoint does not belong to this job state, or undefined when it does. */
function checkpointProblem({ store }: CrewServices, job: Job): string | undefined {
  const saved = store.checkpoints.latest(job.key);
  if (saved === undefined) return "there is no checkpoint";
  const next = asJobStep(saved.nextStep);
  const status = job.attemptId === null ? undefined : store.attempts.get(job.attemptId)?.status;
  const over = status !== undefined && isAttemptOver(status);
  if (next === undefined || !canContinueWith(job.state, next, over)) return `the checkpoint continues with ${saved.nextStep}`;
  try {
    JSON.parse(saved.body);
    return undefined;
  } catch {
    return "the checkpoint cannot be read";
  }
}

/**
 * The attempt counts as used, after a crash and after a stop the crew made itself alike. Otherwise a hung Fixer that
 * the watchdog stops would try the same job again without limit. Its diff is only kept as evidence.
 */
async function interruptAttempt(services: CrewServices, run: JobRun): Promise<void> {
  const { attempt, job } = run;
  const { patch } = await services.adapters.worktrees.diff(attempt.worktree, attempt.baseSha).catch(() => ({ patch: "" }));
  services.store.attempts.keepDiff(attempt.id, limitText(services.mask(patch), MAX_EVIDENCE_BYTES));
  const note = `attempt ${attempt.number} was interrupted and counts as used`;
  const result = passed(note, { attempt: { id: attempt.id, status: "killed", detail: "the crew was interrupted" } });
  await saveUpdate(services, { job, actor: "supervisor", result });
}

async function recheckCandidate(services: CrewServices, run: JobRun): Promise<void> {
  if (run.attemptIsOver || (await candidateIsUnchanged(run))) return;
  const text = "the candidate changed while the crew was down";
  const result = failedAttempt(run.attempt.id, text, [{ source: "guards", text }]);
  await saveUpdate(services, { job: run.job, actor: "verifier", result, to: "FIXING" });
}

async function recheckGate(services: CrewServices, run: JobRun): Promise<void> {
  const { job } = run;
  if (mergeIsDone(services, job)) return;
  if (job.state === "PR_OPEN") {
    // A pr-only job never merges, so the facts of a merge do not matter: it is held at `update`.
    if (autonomyOfJob(job, services.autonomy).mode !== "automerge") return;
    // After an update the head is new and not tested yet. The retest step checks it.
    if (job.candidateSha !== null && services.store.intents.find(job.key, "update_branch", job.candidateSha) !== undefined) return;
    const refusal = await checkMerge(run);
    // When only main moved, the job updates its branch and tests it again.
    if (refusal !== undefined && refusal.reason !== "main_moved") await parkJob(services, job, refusal.reason, refusal.note);
    return;
  }
  const { verdict, reading } = await waitForGate(services, run.gateTarget);
  if (verdict === "unavailable") await parkJob(services, job, "gate_unavailable", "there is no complete gate reading after the restart");
  if (verdict === "not_ok") await parkJob(services, job, "gate_not_ok", `the gate is now ${reading?.status ?? "unknown"}`);
}

async function resumeJob(services: CrewServices, found: Job, crashed: boolean): Promise<void> {
  const { store } = services;
  const job = crashed ? await countCrash(services, found) : found;
  if (!isActive(job.state)) return;
  if (job.state === "LEASED" || job.state === "WORKTREE_READY") {
    await discardUnstarted(services, job);
    store.checkpoints.clear(job.key);
    return;
  }
  const problem = checkpointProblem(services, job);
  if (problem !== undefined) {
    await parkJob(services, job, "unexplained", `the job is ${job.state}, but ${problem}`);
    return;
  }
  if (store.checkpoints.latest(job.key)?.workflowHash !== currentWorkflowHash()) {
    await parkJob(services, job, "workflow_changed", "the steps of a job changed since its checkpoint was saved");
    return;
  }
  const run = new JobRun(services, job);
  if (job.state === "FIXING") {
    if (!run.attemptIsOver) await interruptAttempt(services, run);
  } else if (job.state === "GATE_OK" || job.state === "PR_OPEN") {
    await recheckGate(services, run);
  } else {
    await recheckCandidate(services, run);
  }
}

export async function resumeJobs(services: CrewServices, crashed: boolean): Promise<void> {
  for (const job of services.store.jobs.all()) {
    if (!isActive(job.state)) continue;
    try {
      await resumeJob(services, job, crashed);
    } catch (error) {
      if (!(error instanceof NoAnswerError)) throw error;
      await parkJob(services, services.store.jobs.require(job.key), error.park, error.message);
    }
  }
}
