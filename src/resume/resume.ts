import { isActive } from "../domain/states.js";
import { asJobStep, JOB_STEPS, NIGHT_STEPS, stepNumber, type JobStep } from "../domain/steps.js";
import { recoverMailbox } from "../omega/recovery.js";
import { nowMs } from "../omega/rounds.js";
import { nightThread, type CrewServices } from "../omega/services.js";
import { tidyWorktrees } from "../omega/tidy-worktrees.js";
import { safePath } from "../util/safe-path.js";
import { stopLeftovers } from "./leftovers.js";
import { reconcileIntents } from "./reconcile-intents.js";
import { resumeJobs } from "./resume-by-state.js";

export interface LastStop {
  /** The time of the last line in the log, which is the closest to the moment of a crash. */
  readonly at: string;
  readonly crashed: boolean;
}

interface ResumePoint {
  readonly jobId?: string;
  readonly step: string;
  readonly number: number;
  readonly of: number;
  readonly round?: number;
}

const jobPoint = (jobId: string, step: JobStep): ResumePoint => ({ jobId, step, number: stepNumber(step), of: JOB_STEPS.length });

const nightPoint = (step: (typeof NIGHT_STEPS)[number], round: number): ResumePoint => ({
  step,
  number: NIGHT_STEPS.indexOf(step) + 1,
  of: NIGHT_STEPS.length,
  round,
});

/** In this order: the active job's step, the open step of the round, the next planned job, the end of the round, the next round. */
function resumePoint(services: CrewServices): ResumePoint {
  const { store, runId } = services;
  const jobs = store.jobs.all();
  const round = store.rounds.latest(runId);
  const active = jobs.find(({ state }) => isActive(state));
  if (active !== undefined) {
    const point = jobPoint(active.key, asJobStep(store.checkpoints.latest(active.key)?.nextStep) ?? "lease");
    return round === undefined ? point : { ...point, round: round.number };
  }
  if (round === undefined) return nightPoint("scout", 1);
  if (round.endedAt === null) {
    const open = NIGHT_STEPS.find((step) => !store.deliveries.isDone(nightThread(runId, round.number), step));
    if (open !== undefined) return nightPoint(open, round.number);
    const planned = jobs.find(({ state }) => state === "PLANNED");
    if (planned !== undefined) return { ...jobPoint(planned.key, "lease"), round: round.number };
    return { step: "round_end", number: 1, of: 1, round: round.number };
  }
  if (round.nextAt !== null && Date.parse(round.nextAt) > nowMs(services)) return { step: "idle", number: 1, of: 1, round: round.number };
  return nightPoint("scout", round.number + 1);
}

async function repairMailbox(services: CrewServices): Promise<void> {
  const { mailbox, store, journal, folders, adapters } = services;
  const damaged = await mailbox.setAsideIfDamaged();
  if (damaged !== undefined) {
    journal.write({ agent: "supervisor", event: "mailbox.rebuilt", result: "the mailbox file was damaged", critical: true, data: { evidence: damaged } });
  }
  await mailbox.acknowledgeDone();
  const again = await recoverMailbox(mailbox, store.deliveries, safePath(folders.state, "mailbox-recovery.json"), adapters.clock);
  if (again > 0) journal.write({ agent: "supervisor", event: "mailbox.recovered", result: `${again} delivered again`, data: { again } });
}

/**
 * Brings the crew back to a state it can explain. The order matters: nothing may run beside a leftover process. `last` is
 * set only when this start continues its night. `crashed` says whether the previous start crashed, also when that
 * finished its night (a `fatal` stop), so a job the crew keeps crashing on is still counted.
 */
export async function resumeCrew(services: CrewServices, last: LastStop | undefined, crashed: boolean = last?.crashed === true): Promise<void> {
  await stopLeftovers(services);
  await reconcileIntents(services);
  await repairMailbox(services);
  await resumeJobs(services, crashed);
  await tidyWorktrees(services);
  if (last === undefined) return;
  const { jobId, step, number, of, round } = resumePoint(services);
  services.journal.write({
    ...(jobId === undefined ? {} : { jobId }),
    agent: "supervisor",
    event: "crew.resumed",
    result: `from step ${number} of ${of}: ${step}`,
    data: { step, number, of, stopped_at: last.at, crashed: last.crashed, ...(round === undefined ? {} : { round }) },
  });
}
