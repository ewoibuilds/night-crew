import { isActive, isTerminal, type JobState } from "../domain/states.js";
import { stateCounts } from "../omega/rounds.js";
import { runRole } from "../omega/runtime.js";
import { crewWaits, type CrewServices, type CrewWaits } from "../omega/services.js";
import { MAX_ATTEMPTS } from "../store/attempts.js";
import type { Job } from "../store/jobs.js";
import type { CrewStore } from "../store/store.js";

const NEEDS_CANDIDATE: ReadonlySet<JobState> = new Set<JobState>(["CANDIDATE", "VERIFYING", "BREAKING", "ANALYSING", "REVIEWING", "GATE_OK", "PR_OPEN", "MERGED", "HELD_FOR_PERSON"]);

function problemsOf(store: CrewStore, job: Job): string[] {
  const problems: string[] = [];
  if (NEEDS_CANDIDATE.has(job.state) && job.candidateSha === null) problems.push(`${job.key} is ${job.state} without a candidate`);
  if ((job.state === "PR_OPEN" || job.state === "MERGED" || job.state === "HELD_FOR_PERSON") && job.prNumber === null) problems.push(`${job.key} is ${job.state} without a pull request`);
  const merged = job.candidateSha === null ? undefined : store.intents.find(job.key, "merge", job.candidateSha)?.result;
  if (job.state === "MERGED" && merged !== job.candidateSha) problems.push(`${job.key} is MERGED without a confirmed merge`);
  // A finished job can make no new attempt, and one finished under an earlier, higher limit is no problem. A discarded
  // attempt never reached the model and counts as not started.
  const counted = store.attempts.ofJob(job.key).filter(({ status }) => status !== "discarded");
  if (!isTerminal(job.state) && counted.length > MAX_ATTEMPTS) problems.push(`${job.key} has more than ${MAX_ATTEMPTS} attempts`);
  return problems;
}

export function brokenInvariants(store: CrewStore): string[] {
  const jobs = store.jobs.all();
  const active = jobs.filter(({ state }) => isActive(state));
  const problems = active.length > 1 ? [`${active.length} jobs are active at the same time`] : [];
  const busy = jobs.filter(({ state }) => state === "PLANNED" || isActive(state)).map(({ file }) => file);
  for (const file of new Set(busy.filter((file, index) => busy.indexOf(file) !== index))) {
    problems.push(`two jobs on ${file} are planned or active at the same time`);
  }
  return [...problems, ...jobs.flatMap((job) => problemsOf(store, job))];
}

/** Writes where the night stands. The line's own `time` and `mono_ms` carry the wall clock and the monotonic clock. */
export function writeAlive({ store, journal, runId }: Pick<CrewServices, "store" | "journal" | "runId">): void {
  const round = store.rounds.latest(runId)?.number ?? null;
  const active = store.jobs.all().find(({ state }) => isActive(state));
  const data = { round, job: active?.key ?? null, state: active?.state ?? null, ...stateCounts({ store }) };
  const doing = active === undefined ? "no job active" : `${active.key} is ${active.state}`;
  journal.write({ agent: "sentinel", event: "crew.alive", result: `round ${round ?? "none"}, ${doing}`, data });
  journal.flush();
}

/** Past the step timeout by this much, a job that has not moved is a critical item. */
export const STALL_GRACE_MS = 10 * 60_000;

export type StallVerdict = "moving" | "stalled" | "stop";

export interface StallFacts {
  /** When the active job last changed, on the crew's clock. */
  readonly updatedAtMs: number;
  readonly nowMs: number;
  readonly waits: CrewWaits;
  readonly stepTimeoutMs: number;
}

/**
 * A job older than the step timeout plus `STALL_GRACE_MS` is stalled, and older than twice that, the crew stops so that
 * systemd restarts it. A wait the crew itself records never counts: none while it lasts, and the age counts from its end.
 */
export function judgeStall({ updatedAtMs, nowMs, waits, stepTimeoutMs }: StallFacts): StallVerdict {
  if (waits.active > 0) return "moving";
  const since = Math.max(updatedAtMs, waits.endedAtMs ?? 0);
  const limit = stepTimeoutMs + STALL_GRACE_MS;
  const age = nowMs - since;
  if (age > 2 * limit) return "stop";
  return age > limit ? "stalled" : "moving";
}

/** Watches the active job's last change. Returns true when it asked for the stop. */
function watchStall(services: CrewServices, alerted: Set<string>): boolean {
  const { store, journal, stop, limits, adapters } = services;
  if (stop.request !== undefined) return false;
  const job = store.jobs.all().find(({ state }) => isActive(state));
  const updatedAt = job === undefined ? undefined : store.jobs.updatedAt(job.key);
  if (job === undefined || updatedAt === undefined) return false;
  const verdict = judgeStall({ updatedAtMs: Date.parse(updatedAt), nowMs: adapters.clock.now().getTime(), waits: crewWaits(stop), stepTimeoutMs: limits.stepTimeoutMs });
  if (verdict === "moving") return false;
  const step = store.checkpoints.latest(job.key)?.nextStep ?? job.state;
  const minutes = Math.round((adapters.clock.now().getTime() - Date.parse(updatedAt)) / 60_000);
  const data = { step, state: job.state, since: updatedAt, minutes, file: job.file, rule: job.rule };
  const key = `${job.key}:${step}`;
  if (!alerted.has(key)) {
    alerted.add(key);
    journal.write({ jobId: job.key, agent: "sentinel", event: "job.stalled", result: `${job.key} has not moved for ${minutes} min at ${step}`, critical: true, data });
    journal.flush();
  }
  if (verdict !== "stop") return false;
  const note = `${job.key} did not move for ${minutes} min at ${step}; the crew restarts from its last checkpoint`;
  journal.write({ jobId: job.key, agent: "sentinel", event: "stop.asked", result: note });
  stop.ask({ reason: "stalled", note }, 0);
  return true;
}

/** Checks on a timer, apart from the job loop. Returns a function that ends the watch. */
export function startSentinel(services: CrewServices): () => void {
  const { store, journal, stop, limits } = services;
  let busy = false;
  const alerted = new Set<string>();
  const check = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    const problems = await runRole("sentinel", async () => brokenInvariants(store)).finally(() => {
      busy = false;
    });
    if (problems.length === 0) {
      watchStall(services, alerted);
      return;
    }
    const note = problems.join("; ");
    journal.write({ agent: "sentinel", event: "invariant.broken", result: note, critical: true });
    stop.ask({ reason: "fatal", note }, 0);
  };
  const timer = setInterval(() => void check(), limits.sentinelMs);
  timer.unref();
  // Once a stop is recorded, the stop's own lines come last.
  const alive = setInterval(() => {
    if (stop.request === undefined) writeAlive(services);
  }, limits.aliveMs);
  alive.unref();
  return () => {
    clearInterval(timer);
    clearInterval(alive);
  };
}
