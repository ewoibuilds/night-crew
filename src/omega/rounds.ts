import { JOB_STATES } from "../domain/states.js";
import { NIGHT_LIMITS, type NightLimit } from "../store/night-counts.js";
import type { Round } from "../store/rounds.js";
import { timeOf, type CrewServices } from "./services.js";

export const nowMs = ({ adapters }: Pick<CrewServices, "adapters">): number => adapters.clock.now().getTime();

const iso = (ms: number): string => new Date(ms).toISOString();

const nightStart = ({ store, runId }: Pick<CrewServices, "store" | "runId">): string => store.runs.startedAt(runId);

/** The night's window counts from the start of the run in the database, so a restart never gives it a fresh window. */
export const windowEnd = (services: CrewServices): number => Date.parse(nightStart(services)) + services.limits.nightWindowMs;

export const LIMIT_NAMES: Readonly<Record<NightLimit, string>> = {
  jobs: "jobs",
  fixerRuns: "Fixer runs",
  pullRequests: "pull requests",
  merges: "merges",
};

export interface UsedUp {
  readonly limit: NightLimit;
  readonly count: number;
  readonly max: number;
  readonly at: string;
  /** Set when an outside cap used the limit up before its count did. */
  readonly heldBy?: string;
}

/** The name a hold of a limit has in the log and the report. */
export const BUDGET_CAP = "Tirion's budget cap";

/** The limits that are used up, each with the time it happened, all counted from the database. */
export function usedUpLimits(services: CrewServices): UsedUp[] {
  const since = nightStart(services);
  return NIGHT_LIMITS.flatMap((limit) => {
    const max = services.limits.perNight[limit];
    const uses = services.store.counts.uses(limit, since);
    const at = max <= 0 ? since : uses[max - 1];
    const hold = limit === "fixerRuns" ? services.store.holds.find(services.runId, limit) : undefined;
    if (hold !== undefined && (at === undefined || hold.at < at)) return [{ limit, count: uses.length, max, at: hold.at, heldBy: BUDGET_CAP }];
    return at === undefined ? [] : [{ limit, count: uses.length, max, at }];
  });
}

/** One used-up limit in words, such as `all 6 Fixer runs at <time>` or `Fixer runs at <time> (Tirion's budget cap)`. */
export const usedUpText = ({ limit, max, at, heldBy }: UsedUp): string =>
  heldBy === undefined ? `all ${max} ${LIMIT_NAMES[limit]} at ${at}` : `${LIMIT_NAMES[limit]} at ${at} (${heldBy})`;

export function windowNote(services: CrewServices): string {
  const used = usedUpLimits(services);
  if (used.length === 0) return "the night window is over";
  return `the night window is over; used up: ${used.map(usedUpText).join(", ")}`;
}

export interface PaceWait {
  /** The limit that holds the crew back longest. */
  readonly limit: NightLimit;
  readonly blocked: readonly NightLimit[];
  readonly until: number;
}

/**
 * Each limit allows `ceil(limit * elapsed / window)` uses so far, at least 1. A new job starts only when every count is
 * below its share. Otherwise this says which limits hold it back, and when the last of them allows one more.
 */
export function paceWait(services: CrewServices): PaceWait | undefined {
  const since = nightStart(services);
  const start = Date.parse(since);
  const window = services.limits.nightWindowMs;
  const elapsed = nowMs(services) - start;
  const blocked: NightLimit[] = [];
  let latest: { limit: NightLimit; until: number } | undefined;
  for (const limit of NIGHT_LIMITS) {
    const max = services.limits.perNight[limit];
    const count = services.store.counts.count(limit, since);
    const share = max <= 0 ? 0 : Math.max(1, Math.ceil((max * elapsed) / window));
    if (count < share) continue;
    blocked.push(limit);
    const until = max <= 0 ? start + window : start + Math.floor((count * window) / max) + 1;
    if (latest === undefined || until > latest.until) latest = { limit, until };
  }
  return latest === undefined ? undefined : { ...latest, blocked };
}

/** The number of jobs in each state that has any, by lower-case state name. */
export function stateCounts(services: Pick<CrewServices, "store">): Record<string, number> {
  const jobs = services.store.jobs.all();
  const counts = JOB_STATES.map((state) => [state.toLowerCase(), jobs.filter((job) => job.state === state).length] as const);
  return Object.fromEntries(counts.filter(([, count]) => count > 0));
}

export interface RoundNow {
  readonly round: Round;
  /** Set while the crew waits to scout again after a round that found nothing to do. */
  readonly idleUntil: number | undefined;
}

/** Returns the open round, or the ended one while its idle wait lasts, or else begins the next round. */
export async function roundNow(services: CrewServices): Promise<RoundNow> {
  const { store, journal, runId, hooks } = services;
  const latest = store.rounds.latest(runId);
  if (latest?.endedAt === null) return { round: latest, idleUntil: undefined };
  const nextAt = latest?.nextAt == null ? 0 : Date.parse(latest.nextAt);
  if (latest !== undefined && nextAt > nowMs(services)) return { round: latest, idleUntil: nextAt };
  const round = store.transaction(() => {
    const begun = store.rounds.begin(runId, timeOf(services));
    const data = { round: begun.number, ...stateCounts(services) };
    journal.save({ agent: "supervisor", event: "round.start", result: `round ${begun.number}`, data });
    return begun;
  });
  journal.publish();
  await hooks.reached(`round:start:${round.number}`);
  return { round, idleUntil: undefined };
}

/** Ends a round whose jobs have all ended. A round that took no job is followed by an idle wait before the next scout. */
export async function endRound(services: CrewServices, round: Round): Promise<void> {
  const { store, journal, runId, limits, hooks } = services;
  const idle = store.rounds.jobsTaken(round.startedAt) === 0;
  const at = timeOf(services);
  const nextAt = idle ? iso(nowMs(services) + limits.idleRescanMs) : at;
  store.transaction(() => {
    store.rounds.end(runId, round.number, at, nextAt);
    const { tokens, runs, runsWithoutTokens, usdMicros, runsWithoutUsd } = store.tokens.ofRound(runId, round.number);
    const counts = Object.fromEntries(Object.entries(store.rounds.jobCounts(runId, round.number)).map(([state, n]) => [state.toLowerCase(), n]));
    journal.save({
      agent: "supervisor",
      event: "round.end",
      result: `round ${round.number}`,
      data: {
        round: round.number,
        ...counts,
        tokens,
        runs,
        runs_without_tokens: runsWithoutTokens,
        usd_micros: usdMicros,
        runs_without_usd: runsWithoutUsd,
        next_at: nextAt,
      },
    });
  });
  journal.publish();
  await hooks.reached(`round:end:${round.number}`);
}

export const isoTime = iso;
