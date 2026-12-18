import type { AutonomyMode, ChangeKind } from "../config/autonomy.js";
import { planJobs } from "../domain/plan-jobs.js";
import { isActive } from "../domain/states.js";
import { OutcomesMemory } from "../omega/outcomes-memory.js";
import type { CrewServices } from "../omega/services.js";
import type { Job } from "../store/jobs.js";
import { safePath } from "../util/safe-path.js";
import { whyObsolete } from "./supervisor.js";

export interface PlannedJob {
  readonly job: Job;
  readonly to: "PLANNED" | "SKIPPED" | "SUPERSEDED";
  readonly rank: number;
  readonly note: string;
  readonly kind: ChangeKind;
  readonly mode: AutonomyMode;
}

export interface RoundPlan {
  readonly decisions: readonly PlannedJob[];
  /** Eligible jobs that stay DISCOVERED because a job for their file comes first. */
  readonly waitingForFile: number;
  /** Eligible jobs that stay DISCOVERED because the night has no room for more jobs now. */
  readonly waitingForRoom: number;
  /** Per rule of the jobs found, how often a second candidate merged, as `rule won/ran`, or `none`. */
  readonly secondCandidates: string;
}

/** A file is taken while a job for it is planned or running. */
const takenFiles = (jobs: readonly Job[]): Set<string> =>
  new Set(jobs.filter(({ state }) => state === "PLANNED" || isActive(state)).map(({ file }) => file));

/**
 * Plans at most one job per file. The safest eligible job for a free file is checked first and becomes SUPERSEDED when
 * it is obsolete, and then the next job for that file is tried. Jobs that are not reached stay DISCOVERED for a later
 * round. Only a denied path, a kind of change the autonomy table skips, or a risk over the limit is a skip. The kind and
 * mode are saved on the job, so the decision card and the reports read them from there.
 */
export async function plan(services: CrewServices): Promise<RoundPlan> {
  const { store, limits, folders, runId } = services;
  const all = store.jobs.all();
  const memory = new OutcomesMemory(safePath(folders.state, "outcomes.json"));
  await memory.remember(all, (jobKey) => store.attempts.ofJob(jobKey));

  const discovered = all.filter(({ state }) => state === "DISCOVERED");
  const failures = await memory.failuresByRule(discovered.map(({ rule }) => rule));
  const second = await memory.secondCandidateByRule(discovered.map(({ rule }) => rule));
  const secondCandidates = [...second].filter(([, { ran }]) => ran > 0).map(([rule, { ran, won }]) => `${rule} ${won}/${ran}`);
  const ranked = planJobs(discovered, (rule) => failures.get(rule) ?? 0, { maxRisk: limits.maxRisk }, services.autonomy);
  const byKey = new Map(discovered.map((job) => [job.key, job]));
  const taken = takenFiles(all);
  const started = store.counts.count("jobs", store.runs.startedAt(runId));
  let room = limits.perNight.jobs - started - all.filter(({ state }) => state === "PLANNED").length;
  const decisions: PlannedJob[] = [];
  let waitingForFile = 0;
  let waitingForRoom = 0;
  for (const { key, to, rank, note, kind, mode } of ranked) {
    const job = byKey.get(key);
    if (job === undefined) continue;
    if (to === "SKIPPED") {
      decisions.push({ job, to, rank, note, kind, mode });
    } else if (taken.has(job.file)) {
      waitingForFile += 1;
    } else if (room <= 0) {
      waitingForRoom += 1;
    } else {
      const obsolete = await whyObsolete(services, job);
      if (obsolete === undefined) {
        taken.add(job.file);
        room -= 1;
      }
      decisions.push(obsolete === undefined ? { job, to: "PLANNED", rank, note, kind, mode } : { job, to: "SUPERSEDED", rank, note: obsolete, kind, mode });
    }
  }
  return { decisions, waitingForFile, waitingForRoom, secondCandidates: secondCandidates.length === 0 ? "none" : secondCandidates.join(", ") };
}
