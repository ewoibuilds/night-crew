import type { AutonomyMode, ChangeKind } from "../config/autonomy.js";
import { planJobs } from "../domain/plan-jobs.js";
import { isActive } from "../domain/states.js";
import { OutcomesMemory } from "../omega/outcomes-memory.js";
import type { CrewServices } from "../omega/services.js";
import type { Job } from "../store/jobs.js";
import type { PickReason, RoundRanking } from "../store/rankings.js";
import { safePath } from "../util/safe-path.js";
import { applyRanking, MAX_RANKED, rankRound, type RankCandidate } from "./planner-rank.js";
import { whyObsolete } from "./supervisor.js";

export interface PlannedJob {
  readonly job: Job;
  readonly to: "PLANNED" | "SKIPPED" | "SUPERSEDED";
  readonly rank: number;
  readonly note: string;
  readonly kind: ChangeKind;
  readonly mode: AutonomyMode;
  /** The reason code the model picked a planned job for. Missing when the job came in rule order. */
  readonly pick?: PickReason;
}

export interface RoundPlan {
  readonly decisions: readonly PlannedJob[];
  /** Eligible jobs that stay DISCOVERED because a job for their file comes first. */
  readonly waitingForFile: number;
  /** Eligible jobs that stay DISCOVERED because the night has no room for more jobs now. */
  readonly waitingForRoom: number;
  /** Per rule of the jobs found, how often a second candidate merged, as `rule won/ran`, or `none`. */
  readonly secondCandidates: string;
  /** How the round was ordered: by the model inside the rules, or by the rules alone. */
  readonly ranking: RoundRanking;
}

/** A file is taken while a job for it is planned or running. */
const takenFiles = (jobs: readonly Job[]): Set<string> =>
  new Set(jobs.filter(({ state }) => state === "PLANNED" || isActive(state)).map(({ file }) => file));

/** Jobs this night planned, per file. */
function fileJobsTonight(jobs: readonly Job[], runId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { file, plannedRun } of jobs) if (plannedRun === runId) counts.set(file, (counts.get(file) ?? 0) + 1);
  return counts;
}

interface Eligible extends RankCandidate {
  readonly rank: number;
  readonly note: string;
  /** Already found not obsolete, so it is not asked again. */
  readonly fresh: boolean;
}

/**
 * Plans at most one job per file. The rules decide everything a job may be: only a denied path, a kind of change the
 * autonomy table skips, a rule the rule table skips, or a risk over the limit is a skip. Then, while the night has room,
 * the safest eligible job of each free file is checked, up to `MAX_RANKED` of them, and becomes SUPERSEDED when it is
 * obsolete, after which the next job for that file is tried. The Planner's model orders only those candidates; the other
 * eligible jobs follow in rule order and are checked as they are reached. Jobs that are not reached stay DISCOVERED for a
 * later round. The kind and mode are saved on the job, so the decision card and the reports read them from there.
 * Undefined when the crew was stopped while the model ranked.
 */
export async function plan(services: CrewServices, round: number): Promise<RoundPlan | undefined> {
  const { store, limits, folders, runId } = services;
  const all = store.jobs.all();
  const memory = new OutcomesMemory(safePath(folders.state, "outcomes.json"));
  await memory.remember(all, (jobKey) => store.attempts.ofJob(jobKey));

  const discovered = all.filter(({ state }) => state === "DISCOVERED");
  const rules = discovered.map(({ rule }) => rule);
  const failures = await memory.failuresByRule(rules);
  const second = await memory.secondCandidateByRule(rules);
  const secondCandidates = [...second].filter(([, { ran }]) => ran > 0).map(([rule, { ran, won }]) => `${rule} ${won}/${ran}`);
  const ranked = planJobs(discovered, (rule) => failures.get(rule) ?? 0, { maxRisk: limits.maxRisk }, services.autonomy);
  const byKey = new Map(discovered.map((job) => [job.key, job]));
  const taken = takenFiles(all);
  const started = store.counts.count("jobs", store.runs.startedAt(runId));
  let room = limits.perNight.jobs - started - all.filter(({ state }) => state === "PLANNED").length;
  const decisions: PlannedJob[] = [];

  // The rules first: skips are final, and the candidates the model may order are found while the night has room.
  const candidates: Eligible[] = [];
  const later: Eligible[] = [];
  const candidateFiles = new Set<string>();
  // Without a model, only the jobs the night has room for are checked, exactly as the rules alone always did.
  const cap = room <= 0 ? 0 : services.adapters.planner === undefined ? Math.min(room, MAX_RANKED) : MAX_RANKED;
  for (const { key, to, rank, risk, note, kind, mode } of ranked) {
    const job = byKey.get(key);
    if (job === undefined) continue;
    if (to === "SKIPPED") {
      decisions.push({ job, to, rank, note, kind, mode });
      continue;
    }
    const eligible = { job, kind, mode, risk, rank, note, fresh: false };
    if (candidates.length >= cap || taken.has(job.file) || candidateFiles.has(job.file)) {
      later.push(eligible);
      continue;
    }
    const obsolete = await whyObsolete(services, job);
    if (obsolete !== undefined) {
      decisions.push({ job, to: "SUPERSEDED", rank, note: obsolete, kind, mode });
      continue;
    }
    candidates.push({ ...eligible, fresh: true });
    candidateFiles.add(job.file);
  }

  const merges = await memory.mergesByRule(candidates.map(({ job }) => job.rule));
  const ranking = await rankRound(services, round, candidates, { failures, merges, second, fileJobs: fileJobsTonight(all, runId) });
  if (ranking === undefined) return undefined;
  const picks = new Map(ranking.picks.map(({ key, reason }) => [key, reason]));

  let waitingForFile = 0;
  let waitingForRoom = 0;
  let order = 0;
  for (const { job, kind, mode, rank, note, fresh } of [...applyRanking(candidates, ranking.picks), ...later]) {
    if (taken.has(job.file)) {
      waitingForFile += 1;
    } else if (room <= 0) {
      waitingForRoom += 1;
    } else {
      const obsolete = fresh ? undefined : await whyObsolete(services, job);
      if (obsolete !== undefined) {
        decisions.push({ job, to: "SUPERSEDED", rank, note: obsolete, kind, mode });
        continue;
      }
      taken.add(job.file);
      room -= 1;
      const pick = picks.get(job.key);
      // Planned jobs run by rank, so a model-ranked job's rank is its place in this round's order.
      const place = ranking.result === "model" ? order : rank;
      decisions.push({ job, to: "PLANNED", rank: place, note, kind, mode, ...(pick === undefined ? {} : { pick }) });
      order += 1;
    }
  }
  return {
    decisions,
    waitingForFile,
    waitingForRoom,
    secondCandidates: secondCandidates.length === 0 ? "none" : secondCandidates.join(", "),
    ranking,
  };
}
