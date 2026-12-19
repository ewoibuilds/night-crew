import type { ModelProbeAnswer } from "../adapters/types.js";
import type { Job } from "../store/jobs.js";
import { isoTime, nowMs, windowEnd } from "./rounds.js";
import { pause, timeOf, type CrewServices } from "./services.js";

/** The crew's own words for the run log and the Morning Report. Tirion's text never goes here. */
export const MODEL_UNAVAILABLE_NOTE = "the model is not reachable: the crew's Claude sign-in may have been lost";

const MINUTE = 60_000;

export const probeMinutes = ({ limits }: Pick<CrewServices, "limits">): number => Math.max(1, Math.round(limits.modelProbeMs / MINUTE));

/** What started an outage: a Fixer or Reviewer run of a job, or the probe at the night's start. */
export type OutageCause = { readonly role: "fixer" | "reviewer"; readonly failed: string | null; readonly job: Job } | { readonly role: "night_start"; readonly failed: string | null; readonly detail: string };

/**
 * Starts an outage of the model unless one lasts already, with one critical line, which becomes one critical Slack
 * message. Call it inside a transaction: the line is saved with the change that found the outage.
 */
export function beginOutage(services: CrewServices, at: string, cause: OutageCause): void {
  const { store, journal, runId } = services;
  const outage = store.outages.begin(runId, at);
  if (outage === undefined) return;
  const job = "job" in cause ? cause.job : undefined;
  journal.save({
    ...(job === undefined ? {} : { jobId: job.key }),
    agent: cause.role === "night_start" ? "supervisor" : cause.role,
    event: "model.unavailable",
    result: "the model is not reachable",
    critical: true,
    data: {
      since: outage.startedAt,
      found_by: cause.role,
      probe_minutes: probeMinutes(services),
      note: MODEL_UNAVAILABLE_NOTE,
      ...("detail" in cause ? { detail: cause.detail } : {}),
      ...(job === undefined ? {} : { file: job.file, rule: job.rule }),
      // Tirion's own message, masked and cut, kept in the run log only. No message is built from it.
      tirion_failed: cause.failed,
    },
  });
}

/** Ends the outage that lasts, with one line that becomes one info message. */
function endOutage(services: CrewServices, answer: ModelProbeAnswer): void {
  const { store, journal, runId } = services;
  const at = timeOf(services);
  const ended = store.transaction(() => {
    const outage = store.outages.end(runId, at);
    if (outage === undefined) return false;
    const minutes = Math.round((Date.parse(at) - Date.parse(outage.startedAt)) / MINUTE);
    journal.save({
      agent: "supervisor",
      event: "model.reachable",
      result: "the model is reachable again",
      data: { since: outage.startedAt, until: at, minutes, detail: answer.detail },
    });
    return true;
  });
  if (ended) journal.publish();
}

/** One probe. Without a probe adapter, the model counts as reachable. */
async function probe({ adapters, stop }: CrewServices): Promise<ModelProbeAnswer> {
  return adapters.model === undefined ? { reachable: true, detail: "no probe is set up" } : adapters.model.probe(stop.drain);
}

/** The probe before the night's first scout. Any outcome is an answer, never a stop. */
export async function probeModelAtStart(model: CrewServices["adapters"]["model"], signal: AbortSignal): Promise<ModelProbeAnswer | undefined> {
  if (model === undefined) return undefined;
  try {
    return await model.probe(signal);
  } catch {
    return { reachable: false, detail: "the probe could not run" };
  }
}

/**
 * Acts on the probe made before the night opened: a failed one starts the night waiting for the model, with the
 * critical line; a good one ends an outage left from before a restart.
 */
export function settleModelAtStart(services: CrewServices, answer: ModelProbeAnswer | undefined): void {
  if (answer === undefined) return;
  if (answer.reachable) {
    endOutage(services, answer);
    return;
  }
  const { store, journal } = services;
  store.transaction(() => beginOutage(services, timeOf(services), { role: "night_start", failed: answer.failed ?? null, detail: answer.detail }));
  journal.publish();
}

/**
 * True when the job's attempt before this one was also discarded because the model was out, and the outage that
 * followed ended at its first probe: the model answered the probe but not this job, twice in a row. Such a job is
 * parked as `model_refused` instead of waiting again. A job only runs again once the outage is over, so the last
 * outage of the run is the one that followed its earlier attempt.
 */
export function modelRefusedJob({ store, runId }: CrewServices, jobKey: string, attemptNumber: number): boolean {
  const before = store.attempts.ofJob(jobKey).filter(({ number }) => number < attemptNumber).at(-1);
  if (before?.status !== "discarded") return false;
  const last = store.outages.ofRun(runId).at(-1);
  return last !== undefined && last.endedAt !== null && last.failedProbes === 0;
}

/** The note of a job parked as `model_refused`. The crew's own words. */
export const modelRefusedNote = (role: "Fixer" | "Reviewer", attempt: number): string =>
  `the ${role} could not reach the model for this job twice in a row, while the probe between them reached it; attempt ${attempt} is discarded and the job is parked, the night goes on with the next job`;

/** True while the model cannot be reached: no new job starts. */
export const modelIsOut = ({ store, runId }: CrewServices): boolean => store.outages.current(runId) !== undefined;

/**
 * One turn of the wait for the model: waits `modelProbeMs`, never past the window, then probes once. A stop ends the
 * wait at once. When the probe is answered the outage ends and the night goes on from its next job.
 */
export async function waitForModel(services: CrewServices): Promise<void> {
  const { journal, stop } = services;
  const until = nowMs(services) + services.limits.modelProbeMs;
  const data = { until: isoTime(until) };
  journal.write({ agent: "supervisor", event: "model.wait", result: `the model is not reachable, the next probe is at ${data.until}`, data });
  journal.flush();
  const waited = await pause(services, Math.min(until, windowEnd(services)) - nowMs(services));
  // The window closed first: the night loop ends the night, with no probe.
  if (!waited || stop.request !== undefined || nowMs(services) >= windowEnd(services)) return;
  const answer = await probe(services);
  if (stop.request !== undefined) return;
  if (answer.reachable) {
    endOutage(services, answer);
    return;
  }
  services.store.outages.noteFailedProbe(services.runId);
  journal.write({
    agent: "supervisor",
    event: "model.probe",
    result: "the model is still not reachable",
    data: { detail: answer.detail, tirion_failed: answer.failed ?? null },
  });
}
