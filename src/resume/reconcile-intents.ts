import { isText, NoAnswerError, orMissing } from "../adapters/ask.js";
import { isTerminal, type JobState } from "../domain/states.js";
import { passed } from "../domain/step-result.js";
import { JobRun } from "../omega/job-run.js";
import { checkMainAfterMerge } from "../omega/main-gate.js";
import { parkJob, saveUpdate } from "../omega/save-step.js";
import { askAdapter, type CrewServices } from "../omega/services.js";
import { resolveIntent, sideEffect } from "../omega/side-effects.js";
import type { Intent, IntentKind } from "../store/intents.js";
import type { Job } from "../store/jobs.js";

const STATE_OF: Readonly<Record<IntentKind, JobState>> = { push: "ANALYSING", open_pr: "GATE_OK", update_branch: "PR_OPEN", merge: "PR_OPEN" };

async function reconcile(services: CrewServices, intent: Intent): Promise<void> {
  const { store, journal } = services;
  const job = store.jobs.require(intent.jobKey);
  if (isTerminal(job.state)) return;
  if (job.state !== STATE_OF[intent.kind] || job.candidateSha !== intent.sha) {
    await parkJob(services, job, "unexplained", `a ${intent.kind} intent for ${intent.sha} does not fit a job that is ${job.state}`);
    return;
  }
  const run = new JobRun(services, job);
  try {
    const seen = await sideEffect(run, intent.kind).look();
    if (seen.kind === "done") {
      resolveIntent(run, intent, seen.result);
    } else if (seen.kind === "refused") {
      resolveIntent(run, intent, `refused: ${seen.reason}`);
      await parkJob(services, job, seen.reason, seen.note);
    }
    journal.write({
      jobId: job.key,
      agent: "supervisor",
      event: "intent.reconciled",
      result: `${intent.kind}: ${seen.kind}`,
      data: { kind: intent.kind, seen: seen.kind },
    });
  } catch (error) {
    if (!(error instanceof NoAnswerError)) throw error;
    await parkJob(services, job, "unexplained", error.message);
  }
}

/** An intent without a result may or may not have happened. The outside service is asked, never assumed. */
export async function reconcileIntents(services: CrewServices): Promise<void> {
  for (const intent of services.store.intents.open()) await reconcile(services, intent);
}

/** The open intents of a parked job that the crew asks about again at the start of each round. */
const UNSETTLED: ReadonlySet<IntentKind> = new Set<IntentKind>(["merge", "open_pr"]);

/**
 * A merge or a pull request whose call got no clear answer, on a job that was parked with its intent still open, may
 * have happened. At the start of each round GitHub is asked again, and only asked: the call is never sent again here.
 * A merged pull request makes the job MERGED with GitHub's merge commit, after the same check of main's gate as any
 * merge. A pull request that exists is recorded on the job, which stays parked. Anything else leaves the job parked and
 * resolves the intent, so it is asked once. No answer leaves everything as it is for the next round.
 */
export async function reconcileUnsettled(services: CrewServices): Promise<void> {
  const { store, stop } = services;
  for (const intent of store.intents.open()) {
    if (stop.request !== undefined) return;
    if (!UNSETTLED.has(intent.kind)) continue;
    const job = store.jobs.require(intent.jobKey);
    if (job.state !== "PARKED" || job.candidateSha !== intent.sha) continue;
    await reconcileParked(services, job, intent);
  }
}

async function reconcileParked(services: CrewServices, job: Job, intent: Intent): Promise<void> {
  const { journal, adapters } = services;
  const run = new JobRun(services, job);
  const write = (seen: string, data: Record<string, string | number | null> = {}): void => {
    journal.write({ jobId: job.key, agent: "supervisor", event: "intent.reconciled", result: `${intent.kind}: ${seen}`, data: { kind: intent.kind, seen, parked: true, ...data } });
  };
  try {
    const seen = await sideEffect(run, intent.kind).look();
    if (seen.kind === "refused") {
      resolveIntent(run, intent, `refused: ${seen.reason}`);
      write("refused", { note: services.mask(seen.note) });
      return;
    }
    if (seen.kind === "not_done") {
      const what = intent.kind === "merge" ? "not merged" : "no pull request";
      resolveIntent(run, intent, `refused: ${what} when asked again`);
      write("not_done");
      return;
    }
    if (intent.kind === "open_pr") {
      const prNumber = Number(seen.result);
      await saveUpdate(services, { job, actor: "supervisor", result: passed(`pull request ${prNumber} exists; the job stays parked`, { details: { prNumber } }) });
      resolveIntent(run, intent, seen.result);
      write("done", { pr: prNumber });
      return;
    }
    const { prNumber } = run;
    const mergedSha = await askAdapter(services, { what: "the merge commit", call: () => adapters.codeHost.mergeCommit(prNumber), accept: orMissing(isText) });
    // Before the job is saved, as after any merge: a crash during the check asks GitHub again and checks again.
    const main = await checkMainAfterMerge(services, { jobKey: job.key, prNumber, mergedSha });
    const data = { tested_sha: intent.sha, merged_sha: mergedSha ?? null, main_gate: main.verdict, merges_held: main.held, reconciled: true };
    const result = passed(`pull request ${prNumber} is merged; GitHub showed it when asked again after the merge call got no clear answer`, {
      details: { parkReason: null },
      data,
    });
    await saveUpdate(services, { job, actor: "supervisor", result, to: "MERGED", checkpoint: { step: "merge", nextStep: undefined, workflowHash: "", body: "" } });
    resolveIntent(run, intent, seen.result);
    write("done", { pr: prNumber, merged_sha: mergedSha ?? null });
  } catch (error) {
    if (!(error instanceof NoAnswerError)) throw error;
    write("no_answer", { error: services.mask(error.message.split("\n", 1)[0] ?? "") });
  }
}
