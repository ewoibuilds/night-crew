import { isTerminal } from "../domain/states.js";
import { OrphanAliveError, settleAttempt } from "../omega/attempt-commands.js";
import { parkJob } from "../omega/save-step.js";
import type { CrewServices } from "../omega/services.js";

/** Stops what a dead crew left running, before anything else touches its jobs. */
export async function stopLeftovers(services: CrewServices): Promise<void> {
  const { store, journal } = services;
  for (const id of store.commands.attemptsToClear()) {
    const attempt = store.attempts.get(id);
    if (attempt === undefined) continue;
    try {
      await settleAttempt(services, attempt);
    } catch (error) {
      if (!(error instanceof OrphanAliveError)) throw error;
      const job = store.jobs.require(attempt.jobKey);
      if (!isTerminal(job.state)) await parkJob(services, job, "orphan_alive", error.message);
      else journal.write({ jobId: job.key, agent: "supervisor", event: "processes.alive", result: error.message, critical: true });
    }
  }
}
