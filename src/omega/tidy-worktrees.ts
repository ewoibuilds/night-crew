import { existsSync } from "node:fs";
import { isTerminal } from "../domain/states.js";
import type { CrewServices } from "./services.js";

/** Removes the worktrees of finished jobs, except where a process may still be using one. */
export async function tidyWorktrees({ store, adapters }: CrewServices): Promise<void> {
  for (const job of store.jobs.all()) {
    if (!isTerminal(job.state) || job.parkReason === "orphan_alive") continue;
    for (const { worktree } of store.attempts.ofJob(job.key)) {
      if (existsSync(worktree)) await adapters.worktrees.remove(worktree);
    }
  }
}
