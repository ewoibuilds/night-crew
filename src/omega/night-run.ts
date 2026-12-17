import {
  DurableRunController,
  DurableRunWorker,
  SqliteDurableRunStore,
  type DurableRunRecord,
} from "@future-agi/omega-core";
import { NoAnswerError } from "../adapters/ask.js";
import { countOpenIssues } from "../agents/scout.js";
import { isActive, type ParkReason } from "../domain/states.js";
import { FatalError } from "../domain/stop-reasons.js";
import type { Job } from "../store/jobs.js";
import { safePath } from "../util/safe-path.js";
import { runJob } from "./job-workflow.js";
import { scoutAndPlan } from "./night-steps.js";
import { createRole, createRuntime, silentTrace } from "./runtime.js";
import type { CrewServices } from "./services.js";
import { tidyWorktrees } from "./tidy-worktrees.js";

const UNANSWERED: ReadonlySet<ParkReason | null> = new Set<ParkReason | null>(["gate_unavailable", "unexplained"]);

function nextJob({ store }: CrewServices): Job | undefined {
  const jobs = store.jobs.all();
  return jobs.find(({ state }) => isActive(state)) ?? jobs.find(({ state }) => state === "PLANNED");
}

async function runJobs(services: CrewServices): Promise<void> {
  const { store, stop, limits, runId } = services;
  const nightStartedAt = store.runs.startedAt(runId);
  let unanswered = 0;
  while (stop.request === undefined) {
    const job = nextJob(services);
    if (job === undefined) return;
    if (job.state === "PLANNED" && store.attempts.countSince(nightStartedAt) >= limits.maxFixerRunsPerNight) {
      stop.ask({ reason: "budget_exhausted", note: `the night's ${limits.maxFixerRunsPerNight} Fixer runs are used` });
      return;
    }
    await runJob(services, job);
    await tidyWorktrees(services);
    const after = store.jobs.require(job.key);
    if (stop.request === undefined && (isActive(after.state) || after.state === "PLANNED")) {
      throw new FatalError(`The workflow of job ${job.key} ended while the job is ${after.state}.`);
    }
    unanswered = UNANSWERED.has(after.parkReason) ? unanswered + 1 : 0;
    if (unanswered >= limits.circuitBreaks) {
      stop.ask({ reason: "circuit_open", note: `${unanswered} jobs in a row got no usable answer from an outside service` });
    }
  }
}

async function workTheNight(services: CrewServices): Promise<void> {
  const { stop, journal } = services;
  try {
    if (stop.request === undefined) await scoutAndPlan(services);
  } catch (error) {
    if (!(error instanceof NoAnswerError)) throw error;
    stop.ask({ reason: "circuit_open", note: error.message });
  }
  await runJobs(services);
  if (stop.request !== undefined) return;
  const open = await countOpenIssues(services);
  journal.write({
    agent: "scout",
    event: "sonar.count",
    result: open === undefined ? "not read" : `${open} open`,
    data: { when: "after", open: open ?? null },
  });
}

const isOpenRun = ({ status, metadata }: DurableRunRecord, runId: string): boolean =>
  metadata?.["nightRunId"] === runId && (status === "queued" || status === "running");

/**
 * The night is one durable Omega run. After a crash the worker takes the same run again, and the work
 * itself continues from SQLite.
 */
export async function runNight(services: CrewServices): Promise<void> {
  const { runId, folders } = services;
  let failure: { readonly error: unknown } | undefined;
  let finished = false;
  const supervisor = createRole("supervisor", { night: "string" }, async () => {
    try {
      await workTheNight(services);
      finished = true;
      return { finished };
    } catch (error) {
      failure = { error };
      throw error;
    }
  });
  const runs = await SqliteDurableRunStore.open(safePath(folders.state, "omega-runs.sqlite"));
  try {
    const controller = new DurableRunController({ runtime: createRuntime([supervisor]), store: runs, trace: silentTrace });
    await controller.submitIfAbsent(
      supervisor.spec,
      { input: JSON.stringify({ night: runId }) },
      (records) => records.some((record) => isOpenRun(record, runId)),
      { metadata: { nightRunId: runId } },
    );
    // The instance lock proves that no other worker is alive, so a run that looks busy is a dead one.
    const worker = new DurableRunWorker({ controller, workerId: "night-crew", recoverStaleAfterMs: 0 });
    const record = await worker.runOnce();
    if (failure !== undefined) throw failure.error;
    if (!finished) throw new FatalError(`The night run did not start: ${record?.error ?? "Omega had no run to give"}`);
  } finally {
    runs.close();
  }
}
