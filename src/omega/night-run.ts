import {
  DurableRunController,
  DurableRunWorker,
  SqliteDurableRunStore,
  type DurableRunRecord,
} from "@future-agi/omega-core";
import { NoAnswerError } from "../adapters/ask.js";
import { GitError } from "../adapters/types.js";
import { countOpenIssues } from "../agents/scout.js";
import { reconcileUnsettled } from "../resume/reconcile-intents.js";
import { autonomyOfJob, autonomyReason } from "../config/autonomy.js";
import { isActive, type ParkReason } from "../domain/states.js";
import { passed } from "../domain/step-result.js";
import { FatalError } from "../domain/stop-reasons.js";
import type { Job } from "../store/jobs.js";
import { safePath } from "../util/safe-path.js";
import { runJob } from "./job-workflow.js";
import { releaseUnreadHold } from "./main-gate.js";
import { modelIsOut, waitForModel } from "./model-outage.js";
import { scoutAndPlan } from "./night-steps.js";
import { endRound, isoTime, LIMIT_NAMES, nowMs, paceWait, roundNow, usedUpLimits, windowEnd, windowNote } from "./rounds.js";
import { createRole, createRuntime, silentTrace } from "./runtime.js";
import { saveUpdate } from "./save-step.js";
import { beginServiceOutage, outageOf, serviceIsOut, ServiceOutageError, waitForService } from "./service-outage.js";
import { pause, type CrewServices } from "./services.js";
import { tidyWorktrees } from "./tidy-worktrees.js";

const UNANSWERED: ReadonlySet<ParkReason | null> = new Set<ParkReason | null>(["gate_unavailable", "unexplained"]);

function nextJob({ store }: CrewServices): Job | undefined {
  const jobs = store.jobs.all();
  return jobs.find(({ state }) => isActive(state)) ?? jobs.find(({ state }) => state === "PLANNED");
}

/**
 * Skips a PLANNED job whose mode is now `skip`, because the table changed after the Planner saved it, with the words the
 * Planner uses for a skip. No Fixer run is spent on it. Returns whether the job was skipped.
 */
async function skipByPolicy(services: CrewServices, job: Job): Promise<boolean> {
  if (job.state !== "PLANNED" || autonomyOfJob(job, services.autonomy).mode !== "skip") return false;
  const note = autonomyReason(job, services.autonomy);
  const result = passed(note, { details: { planNote: note, autonomyMode: "skip" } });
  await saveUpdate(services, { job, actor: "planner", result, to: "SKIPPED" });
  return true;
}

/** Jobs in a row that ended a way the night counts. Any other end of a job starts a count again. */
interface InARow {
  /** An outside service left the job without an answer. */
  readonly unanswered: number;
  /** Tirion denied a permission. */
  readonly denied: number;
}

/** Runs one job, and keeps count of the jobs in a row that ended a way that can stop the night. */
async function runOneJob(services: CrewServices, job: Job, { unanswered, denied }: InARow): Promise<InARow> {
  const { store, stop, limits } = services;
  // SonarQube or GitHub gave a step no answer: the job keeps its state and checkpoint, and waits with the night.
  let serviceOut = false;
  try {
    await runJob(services, job);
  } catch (error) {
    if (!(error instanceof ServiceOutageError)) throw error;
    serviceOut = true;
  }
  await tidyWorktrees(services);
  const after = store.jobs.require(job.key);
  // A job goes back to PLANNED only when the model could not be reached, and that starts an outage.
  const modelOut = after.state === "PLANNED" && modelIsOut(services);
  if (stop.request === undefined && !serviceOut && (isActive(after.state) || (after.state === "PLANNED" && !modelOut))) {
    throw new FatalError(`The workflow of job ${job.key} ended while the job is ${after.state}.`);
  }
  // An outage of the model, SonarQube or GitHub is waited out with probes, so a job it sent back neither counts toward
  // the circuit nor starts the count again.
  let inARow = modelOut || serviceOut ? unanswered : UNANSWERED.has(after.parkReason) ? unanswered + 1 : 0;
  if (inARow >= limits.circuitBreaks && stop.request === undefined) {
    await coolDown(services, inARow);
    inARow = 0;
  }
  const deniedInARow = after.parkReason === "permission_denied" ? denied + 1 : 0;
  if (deniedInARow >= limits.deniedInARow) {
    stop.ask({ reason: "fatal", note: `Tirion denied a permission in ${deniedInARow} jobs in a row; its settings look wrong` });
  }
  return { unanswered: inARow, denied: deniedInARow };
}

/**
 * The reason of a cool-down. An outage never gets here: it is waited out. Only jobs that a service that answers left
 * without a usable answer count, for example three gate readings whose analysis did not arrive in time.
 */
export const circuitNote = (inARow: number): string =>
  `${inARow} jobs in a row got no usable answer from an outside service that answers (a refusal, an answer that could not be used, or no answer again after it answered the probes)`;

/**
 * The circuit tripped: the crew starts no job for `circuitCooldownMs`, never past the window, with one
 * `circuit.cooldown` line, and then carries on with the count at zero. Counting never ends the night.
 */
async function coolDown(services: CrewServices, inARow: number): Promise<void> {
  const { journal, limits } = services;
  const until = Math.min(nowMs(services) + limits.circuitCooldownMs, windowEnd(services));
  const minutes = Math.ceil(Math.max(0, until - nowMs(services)) / MINUTE);
  const reason = circuitNote(inARow);
  const data = { reason, minutes, in_a_row: inARow, until: isoTime(until) };
  journal.write({ agent: "supervisor", event: "circuit.cooldown", result: `${reason}; the crew starts no job for ${minutes} minutes, until ${data.until}, then carries on`, data });
  journal.flush();
  await waitUntil(services, until);
}

/** Writes each used-up limit once per start, and returns whether any is used up. */
function noticeLimits(services: CrewServices, noticed: Set<string>): boolean {
  const used = usedUpLimits(services);
  for (const { limit, count, max, at, heldBy } of used.filter(({ limit }) => !noticed.has(limit))) {
    noticed.add(limit);
    const result =
      heldBy === undefined
        ? `all ${max} ${LIMIT_NAMES[limit]} are used, no new job starts tonight`
        : `${heldBy} holds the ${LIMIT_NAMES[limit]}, no new job starts tonight`;
    const data = { limit, count, max, at, ...(heldBy === undefined ? {} : { held_by: heldBy }) };
    services.journal.write({ agent: "supervisor", event: "limit.reached", result, data });
  }
  return used.length > 0;
}

/** Waits until a time, but never past the end of the window. A stop cuts it short. */
const waitUntil = (services: CrewServices, until: number): Promise<boolean> =>
  pause(services, Math.min(until, windowEnd(services)) - nowMs(services));

const MINUTE = 60_000;

/** The pause before the next try, after `tries` tries in a row got no answer. The last pause repeats. */
function retryPause({ limits }: CrewServices, tries: number): number {
  const pauses = limits.scoutRetryMs;
  return pauses[Math.min(tries, pauses.length - 1)] ?? 15 * MINUTE;
}

/**
 * Scouts and plans the round unless that is done, and returns the tries in a row that got no answer. With no usable
 * answer from an outside service, the crew writes `scout.wait` and waits, and the next pass tries the same round again.
 * Only the window, a stop or a real fault ends the night while it waits.
 */
async function scoutOrWait(services: CrewServices, round: number, tries: number): Promise<number> {
  try {
    await scoutAndPlan(services, round);
    return 0;
  } catch (error) {
    // A git failure of the clone, such as a stale lock file, is waited on as no answer is: it never ends the night.
    const gitFailed = error instanceof GitError && services.stop.request === undefined;
    if (!gitFailed && !(error instanceof NoAnswerError)) throw error;
    // A stop is under way, so there is no next try to name.
    if (services.stop.drain.aborted) return tries + 1;
    // No answer at all: the outage is waited out with probes, and the next pass scouts again.
    const service = outageOf(error);
    if (service !== undefined && error instanceof NoAnswerError) {
      beginServiceOutage(services, service, error.message, null, error.limited);
      return tries + 1;
    }
    const what = error instanceof NoAnswerError ? error.what : "the fork clone";
    const message = error instanceof GitError ? `git failed: ${error.firstLine}` : error instanceof Error ? error.message : String(error);
    const until = isoTime(nowMs(services) + retryPause(services, tries));
    const data = { round, what, error: message, try: tries + 1, until };
    services.journal.write({ agent: "scout", event: "scout.wait", result: `no answer about ${what}, the next try is at ${until}`, data });
    services.journal.flush();
    await waitUntil(services, Date.parse(until));
    return tries + 1;
  }
}

/**
 * A night is a series of rounds of scout, plan and jobs, until the window closes or something stops the crew. The crew
 * waits only for a reason the log names: pacing, a used-up limit, a round that found nothing to do, or a model that
 * cannot be reached.
 */
async function workInRounds(services: CrewServices): Promise<void> {
  const { stop, journal, store } = services;
  const noticed = new Set<string>();
  let inARow: InARow = { unanswered: 0, denied: 0 };
  let scoutTries = 0;
  let reconciledRound: number | undefined;
  while (stop.request === undefined) {
    if (nowMs(services) >= windowEnd(services)) {
      stop.ask({ reason: "window_closed", note: windowNote(services) });
      break;
    }
    if (modelIsOut(services)) {
      await waitForModel(services);
      continue;
    }
    if (serviceIsOut(services)) {
      await waitForService(services);
      // The outage ended: a hold the crew set only because main's gate could not be read is read again.
      if (!serviceIsOut(services) && stop.request === undefined) await releaseUnreadHold(services);
      continue;
    }
    const { round, idleUntil } = await roundNow(services);
    // A merge or a pull request of a parked job that got no clear answer: GitHub is asked again, once a round.
    if (round.number !== reconciledRound) {
      reconciledRound = round.number;
      await reconcileUnsettled(services);
      if (stop.request !== undefined) break;
    }
    if (idleUntil !== undefined) {
      const data = { round: round.number, until: isoTime(idleUntil) };
      journal.write({ agent: "supervisor", event: "crew.idle", result: `nothing to do, the next scout is at ${data.until}`, data });
      await waitUntil(services, idleUntil);
      continue;
    }
    const active = store.jobs.all().some(({ state }) => isActive(state));
    if (noticeLimits(services, noticed) && !active) {
      await waitUntil(services, windowEnd(services));
      continue;
    }
    if (!active) {
      scoutTries = await scoutOrWait(services, round.number, scoutTries);
      if (scoutTries > 0) continue;
    }
    if (stop.request !== undefined) break;
    const job = nextJob(services);
    if (job === undefined) {
      await endRound(services, round);
      continue;
    }
    if (await skipByPolicy(services, job)) continue;
    const wait = job.state === "PLANNED" ? paceWait(services) : undefined;
    if (wait !== undefined) {
      const data = { round: round.number, limit: wait.limit, blocked: wait.blocked.join(","), until: isoTime(wait.until) };
      journal.write({ agent: "supervisor", event: "round.wait", result: `${LIMIT_NAMES[wait.limit]} wait for their share until ${data.until}`, data });
      await waitUntil(services, wait.until);
      continue;
    }
    inARow = await runOneJob(services, job, inARow);
  }
}

async function workTheNight(services: CrewServices): Promise<void> {
  const { stop, journal } = services;
  await workInRounds(services);
  if (stop.request?.reason !== "window_closed") return;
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
