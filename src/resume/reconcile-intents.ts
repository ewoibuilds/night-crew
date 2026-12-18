import { NoAnswerError } from "../adapters/ask.js";
import { isTerminal, type JobState } from "../domain/states.js";
import { JobRun } from "../omega/job-run.js";
import { parkJob } from "../omega/save-step.js";
import type { CrewServices } from "../omega/services.js";
import { resolveIntent, sideEffect } from "../omega/side-effects.js";
import type { Intent, IntentKind } from "../store/intents.js";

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
