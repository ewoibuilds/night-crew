import { setTimeout as delay } from "node:timers/promises";
import type { AttemptCommand, AttemptContext, CommandOutcome } from "../adapters/types.js";
import type { JobStep } from "../domain/steps.js";
import { findProcesses, type AttemptTarget } from "../process/find-processes.js";
import { readBootId } from "../process/identity.js";
import { stopProcesses, type StopOutcome } from "../process/stop-processes.js";
import type { Attempt } from "../store/attempts.js";
import { runOutsideCommand, type CommandRole } from "./command-runner.js";
import { timeOf, type CrewServices } from "./services.js";

const RECORD_POLL_MS = 25;

/** Something still runs for an attempt, or in its worktree. Nothing may start beside it. */
export class OrphanAliveError extends Error {
  override readonly name = "OrphanAliveError";
}

type CommandServices = Pick<CrewServices, "store" | "journal" | "processes" | "limits" | "adapters" | "stop">;

function describeLeftovers({ survivors, foreign }: StopOutcome): string {
  const list = (items: readonly { readonly pid: number }[]): string => items.map(({ pid }) => pid).join(", ");
  const parts = [
    survivors.length > 0 ? `could not stop process ${list(survivors)}` : "",
    foreign.length > 0 ? `process ${list(foreign)} uses the worktree without the attempt id and was left alone` : "",
  ];
  return parts.filter((part) => part !== "").join("; ");
}

/** Stops everything an attempt left running, and only returns when it is confirmed gone. */
export async function settleAttempt(services: CommandServices, attempt: Attempt): Promise<void> {
  const { store, journal, processes, limits } = services;
  const outcome = await stopProcesses({ attemptId: attempt.id, worktree: attempt.worktree }, processes, limits.stop);
  if (outcome.stopped.length > 0) {
    journal.write({
      jobId: attempt.jobKey,
      agent: "supervisor",
      event: "processes.stopped",
      result: `${outcome.stopped.length} stopped`,
      data: { attempt: attempt.number, pids: outcome.stopped.map(({ pid }) => pid).join(" ") },
    });
  }
  const problem = describeLeftovers(outcome);
  if (problem !== "") throw new OrphanAliveError(problem);
  store.commands.cleared(attempt.id, timeOf(services));
}

/** Omega does not return the pid, so the process is looked up by its attempt id while it runs. */
async function recordProcess(services: CommandServices, row: number, target: AttemptTarget, ended: AbortSignal): Promise<void> {
  const { table, ownUid, selfPid } = services.processes;
  while (!ended.aborted) {
    const [found] = findProcesses(target, { table, ownUid, selfPid }).matches;
    if (found !== undefined) {
      services.store.commands.started(row, { pid: found.pid, startTime: found.startTime, bootId: readBootId() });
      return;
    }
    await delay(RECORD_POLL_MS);
  }
}

async function runTracked(
  services: CommandServices,
  attempt: Attempt,
  role: CommandRole,
  step: JobStep,
  command: AttemptCommand,
): Promise<CommandOutcome> {
  const row = services.store.commands.begin({ attemptId: attempt.id, role, step, at: timeOf(services) });
  const target = { attemptId: attempt.id, worktree: attempt.worktree };
  const ended = new AbortController();
  const recorded = recordProcess(services, row, target, ended.signal);
  try {
    const { exitCode, stdout, stderr, timedOut } = await runOutsideCommand({
      ...command,
      ...target,
      role,
      signal: services.stop.cancel,
    });
    return { exitCode, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) };
  } finally {
    ended.abort();
    await recorded;
    await settleAttempt(services, attempt);
  }
}

export function attemptContext(services: CommandServices, attempt: Attempt, role: CommandRole, step: JobStep): AttemptContext {
  return {
    jobKey: attempt.jobKey,
    attemptId: attempt.id,
    worktree: attempt.worktree,
    signal: services.stop.cancel,
    run: (command) => runTracked(services, attempt, role, step, command),
  };
}
