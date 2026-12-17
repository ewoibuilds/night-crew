import { isActive } from "../domain/states.js";
import { asJobStep, JOB_STEPS, NIGHT_STEPS, stepNumber, type JobStep } from "../domain/steps.js";
import { recoverMailbox } from "../omega/recovery.js";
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
}

const jobPoint = (jobId: string, step: JobStep): ResumePoint => ({ jobId, step, number: stepNumber(step), of: JOB_STEPS.length });

function resumePoint({ store, runId }: CrewServices): ResumePoint {
  const jobs = store.jobs.all();
  const active = jobs.find(({ state }) => isActive(state));
  if (active !== undefined) {
    return jobPoint(active.key, asJobStep(store.checkpoints.latest(active.key)?.nextStep) ?? "lease");
  }
  const open = NIGHT_STEPS.find((step) => !store.deliveries.isDone(nightThread(runId), step));
  if (open !== undefined) return { step: open, number: NIGHT_STEPS.indexOf(open) + 1, of: NIGHT_STEPS.length };
  const planned = jobs.find(({ state }) => state === "PLANNED");
  return planned === undefined ? { step: "report", number: 1, of: 1 } : jobPoint(planned.key, "lease");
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

/** Brings the crew back to a state it can explain. The order matters: nothing may run beside a leftover process. */
export async function resumeCrew(services: CrewServices, last: LastStop | undefined): Promise<void> {
  await stopLeftovers(services);
  await reconcileIntents(services);
  await repairMailbox(services);
  await resumeJobs(services, last?.crashed === true);
  await tidyWorktrees(services);
  if (last === undefined) return;
  const { jobId, step, number, of } = resumePoint(services);
  services.journal.write({
    ...(jobId === undefined ? {} : { jobId }),
    agent: "supervisor",
    event: "crew.resumed",
    result: `from step ${number} of ${of}: ${step}`,
    data: { step, number, of, stopped_at: last.at, crashed: last.crashed },
  });
}
