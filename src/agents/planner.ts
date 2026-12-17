import { planJobs, type JobDecision } from "../domain/plan-jobs.js";
import { OutcomesMemory } from "../omega/outcomes-memory.js";
import type { CrewServices } from "../omega/services.js";
import type { Job } from "../store/jobs.js";
import { safePath } from "../util/safe-path.js";
import { whyObsolete } from "./supervisor.js";

export interface PlannedJob {
  readonly job: Job;
  readonly to: JobDecision["to"] | "SUPERSEDED";
  readonly rank: number;
  readonly note: string;
}

export async function plan(services: CrewServices): Promise<PlannedJob[]> {
  const { store, limits, folders } = services;
  const all = store.jobs.all();
  const memory = new OutcomesMemory(safePath(folders.state, "outcomes.json"));
  await memory.remember(all);

  const gone: PlannedJob[] = [];
  const candidates: Job[] = [];
  for (const job of all.filter(({ state }) => state === "DISCOVERED")) {
    const obsolete = await whyObsolete(services, job);
    if (obsolete === undefined) candidates.push(job);
    else gone.push({ job, to: "SUPERSEDED", rank: 0, note: obsolete });
  }
  const failures = await memory.failuresByRule(candidates.map(({ rule }) => rule));
  const waiting = all.filter(({ state }) => state === "PLANNED").length;
  const decisions = planJobs(candidates, (rule) => failures.get(rule) ?? 0, {
    maxRisk: limits.maxRisk,
    room: limits.maxJobsPerNight - waiting,
  });
  const byKey = new Map(candidates.map((job) => [job.key, job]));
  const planned = decisions.flatMap(({ key, to, rank, note }) => {
    const job = byKey.get(key);
    return job === undefined ? [] : [{ job, to, rank, note }];
  });
  return [...gone, ...planned];
}
