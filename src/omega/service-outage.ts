import { CredentialError, NoAnswerError } from "../adapters/ask.js";
import { isOutageService, type OutageService } from "../store/service-outages.js";
import { isoTime, nowMs, windowEnd } from "./rounds.js";
import { pause, timeOf, type CrewServices } from "./services.js";

const MINUTE = 60_000;
const SECOND = 1_000;

/** The service an error says gave no answer at all, at the network level or with a 5xx. A refusal names none. */
export function outageOf(error: unknown): OutageService | undefined {
  return error instanceof NoAnswerError && isOutageService(error.outage) ? error.outage : undefined;
}

/**
 * A step got no answer from SonarQube or GitHub, so the job stops where it is: it keeps its state and its last
 * checkpoint, and the step that got no answer runs again once the service answers. Nothing that happened is redone.
 */
export class ServiceOutageError extends Error {
  override readonly name = "ServiceOutageError";

  constructor(readonly service: OutageService) {
    super(`${service} gave no answer; the job waits for it`);
  }
}

/** The words of the Slack message and the log at the start of an outage. */
export const outageStartWords = (service: OutageService): string => `${service} is not answering; the crew is waiting and will carry on by itself`;

/** The words at the start of an outage that is a rate limit. */
export const limitStartWords = (service: OutageService, until: string | undefined): string =>
  `${service} limits the crew's requests; the crew is waiting ${until === undefined ? "with probes" : `until ${until}`} and will carry on by itself`;

/** The words at the end of an outage. */
export const outageEndWords = (service: OutageService, minutes: number): string =>
  `${service} did not answer for ${minutes} min; the crew waited and carried on`;

/** True while SonarQube or GitHub gives no answer: no new job starts and no merge happens. */
export const serviceIsOut = ({ store, runId }: Pick<CrewServices, "store" | "runId">): boolean => store.serviceOutages.current(runId) !== undefined;

/**
 * Starts an outage of the service unless one lasts already, with one `outage.started` line. A rate limit names the reset
 * time its headers gave, if any: the wait lasts until then before the first probe. A later reset of an outage that lasts
 * moves its time on.
 */
export function beginServiceOutage(
  services: CrewServices,
  service: OutageService,
  error: string,
  jobKey: string | null,
  limited?: { readonly until: number | undefined },
): void {
  const { store, journal, runId, mask } = services;
  const at = timeOf(services);
  const resumeAt = limited?.until === undefined ? null : isoTime(limited.until);
  store.transaction(() => {
    const outage = store.serviceOutages.begin(runId, service, at, jobKey, resumeAt);
    if (outage === undefined) {
      const lasting = store.serviceOutages.current(runId, service);
      if (resumeAt !== null && (lasting?.resumeAt === null || (lasting?.resumeAt ?? "") < resumeAt)) store.serviceOutages.setResumeAt(runId, service, resumeAt);
      return;
    }
    journal.save({
      ...(jobKey === null ? {} : { jobId: jobKey }),
      agent: "supervisor",
      event: "outage.started",
      result: limited === undefined ? outageStartWords(service) : limitStartWords(service, resumeAt ?? undefined),
      data: { service, since: at, error: mask(error.split("\n", 1)[0] ?? ""), ...(limited === undefined ? {} : { limited: true, resume_at: resumeAt }) },
    });
  });
  journal.publish();
}

/**
 * True when the last outage of this service in the run was found by this same job and has ended: the service answered
 * the probes, then gave this job no answer again. Waiting cannot help such a job, so it is parked as today, and that
 * counts toward `circuit_open`.
 */
export function answeredProbesNotJob({ store, runId }: Pick<CrewServices, "store" | "runId">, service: OutageService, jobKey: string): boolean {
  const last = store.serviceOutages.ofRun(runId).filter((outage) => outage.service === service).at(-1);
  return last !== undefined && last.endedAt !== null && last.jobKey === jobKey;
}

/** The pause before the next probe, after `probes` probes, between 80 % and 120 % of its step. */
function probePause({ limits }: CrewServices, probes: number): number {
  const steps = limits.serviceProbeMs;
  const step = steps[Math.min(probes, steps.length - 1)] ?? 15 * MINUTE;
  return Math.round(step * (0.8 + 0.4 * Math.random()));
}

/** One probe. True when the service answered, whatever it said; a credential error stops the crew. */
async function probe({ adapters }: CrewServices, service: OutageService): Promise<boolean> {
  const ping = service === "SonarQube" ? adapters.gate.ping?.bind(adapters.gate) : adapters.codeHost.ping?.bind(adapters.codeHost);
  if (ping === undefined) return true;
  try {
    await ping();
    return true;
  } catch (error) {
    if (error instanceof CredentialError) throw error;
    return outageOf(error) === undefined && !(error instanceof Error && error.name === "AbortError");
  }
}

/** Ends the outage of the service, with one `outage.ended` line. */
async function endServiceOutage(services: CrewServices, service: OutageService): Promise<void> {
  const { store, journal, runId } = services;
  const at = timeOf(services);
  const ended = store.transaction(() => {
    const outage = store.serviceOutages.end(runId, service, at);
    if (outage === undefined) return false;
    const minutes = Math.round((Date.parse(at) - Date.parse(outage.startedAt)) / MINUTE);
    journal.save({
      agent: "supervisor",
      event: "outage.ended",
      result: outageEndWords(service, minutes),
      data: { service, since: outage.startedAt, until: at, minutes, probes: outage.probes },
    });
    return true;
  });
  if (ended) journal.publish();
}

/**
 * One turn of the wait for a service: a pause that grows with each probe, never past the window, then one probe. A
 * stop ends the wait at once. The first probe that answers ends the outage, and the night goes on by itself.
 */
export async function waitForService(services: CrewServices): Promise<void> {
  const { journal, stop, store, runId } = services;
  const outage = store.serviceOutages.current(runId);
  if (outage === undefined) return;
  const { service } = outage;
  // A rate limit's reset time, a second after it, comes before the growing probe pauses; it is used once.
  const reset = outage.resumeAt === null ? Number.NaN : Date.parse(outage.resumeAt) + SECOND;
  const byReset = reset > nowMs(services);
  const until = byReset ? reset : nowMs(services) + probePause(services, outage.probes);
  const data = { service, until: isoTime(until), probe: outage.probes + 1, ...(byReset ? { reset: true } : {}) };
  const result = byReset ? `${service} limits the crew's requests, the next probe is at its reset, ${data.until}` : `${service} is not answering, the next probe is at ${data.until}`;
  journal.write({ agent: "supervisor", event: "outage.wait", result, data });
  journal.flush();
  const waited = await pause(services, Math.min(until, windowEnd(services)) - nowMs(services));
  // Cleared once waited for, so a restart during the wait still waits for the reset.
  if (waited && outage.resumeAt !== null) store.serviceOutages.setResumeAt(runId, service, null);
  // The window closed first: the night loop ends the night, with no probe.
  if (!waited || stop.request !== undefined || nowMs(services) >= windowEnd(services)) return;
  const answered = await probe(services, service);
  if (stop.request !== undefined) return;
  store.serviceOutages.noteProbe(runId, service);
  if (answered) {
    await endServiceOutage(services, service);
    return;
  }
  journal.write({ agent: "supervisor", event: "outage.probe", result: `${service} is still not answering`, data: { service, probes: outage.probes + 1 } });
}
