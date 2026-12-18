import { existsSync } from "node:fs";
import { isTerminal } from "../domain/states.js";
import type { Attempt } from "../store/attempts.js";
import type { Intent } from "../store/intents.js";
import { safePath } from "../util/safe-path.js";
import type { CrewServices } from "./services.js";

/** The name of the test of one update of the branch, for its worktree and its scratch folder. */
export const retestName = (attempt: Attempt, update: Intent): string => `${attempt.id}-retest-${update.id}`;

/** Each update of the branch is tested in a worktree of its own, never in the attempt's. */
export const retestWorktree = ({ folders }: Pick<CrewServices, "folders">, attempt: Attempt, update: Intent): string =>
  safePath(folders.worktrees, retestName(attempt, update));

/** Removes the worktrees of finished jobs, except where a process may still be using one. */
export async function tidyWorktrees(services: CrewServices): Promise<void> {
  const { store, adapters } = services;
  for (const job of store.jobs.all()) {
    if (!isTerminal(job.state) || job.parkReason === "orphan_alive") continue;
    const updates = store.intents.ofJob(job.key, "update_branch");
    for (const attempt of store.attempts.ofJob(job.key)) {
      const retests = updates.map((update) => retestWorktree(services, attempt, update));
      for (const worktree of [attempt.worktree, ...retests]) {
        if (existsSync(worktree)) await adapters.worktrees.remove(worktree);
      }
    }
  }
}
