import { existsSync } from "node:fs";
import { GitError } from "../adapters/types.js";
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

/**
 * Removes the worktrees of finished jobs and of discarded attempts, except where a process may still be using one or
 * where one was changed under the crew. A
 * discarded attempt's commands were all confirmed gone before it was discarded.
 */
export async function tidyWorktrees(services: CrewServices): Promise<void> {
  const { store } = services;
  for (const job of store.jobs.all()) {
    // A worktree changed under the crew is evidence for a person, and git must not run in it.
    if (job.parkReason === "orphan_alive" || job.parkReason === "worktree_tampered") continue;
    if (!isTerminal(job.state)) {
      for (const { worktree, status } of store.attempts.ofJob(job.key)) {
        if (status === "discarded" && existsSync(worktree)) await removeWorktree(services, worktree);
      }
      continue;
    }
    const updates = store.intents.ofJob(job.key, "update_branch");
    for (const attempt of store.attempts.ofJob(job.key)) {
      const retests = updates.map((update) => retestWorktree(services, attempt, update));
      for (const worktree of [attempt.worktree, ...retests]) {
        if (existsSync(worktree)) await removeWorktree(services, worktree);
      }
    }
  }
}

/**
 * Removes one worktree. When git fails, for example on a stale lock file, the worktree stays for the next tidy and one
 * `worktree.kept` line names git's message: a leftover folder never ends the night.
 */
async function removeWorktree(services: CrewServices, worktree: string): Promise<void> {
  try {
    await services.adapters.worktrees.remove(worktree);
  } catch (error) {
    if (!(error instanceof GitError) || services.stop.request !== undefined) throw error;
    services.journal.write({ agent: "supervisor", event: "worktree.kept", result: `git could not remove a worktree: ${error.firstLine}`, data: { command: error.command } });
  }
}
