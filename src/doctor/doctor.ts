import { missingVariables } from "../config/env.js";
import { readBootId } from "../process/identity.js";
import { ownerIsAlive, readLock } from "../process/lock.js";
import { linuxProcTable } from "../process/proc-table.js";
import { judgeMachine, readMachine, type MachineFacts } from "./machine.js";

export interface DoctorFacts {
  readonly machine: MachineFacts;
  readonly lock: string;
  /** Names only. A value is never read into the output. */
  readonly missing: readonly string[];
}

export interface DoctorReport {
  readonly lines: readonly string[];
  readonly healthy: boolean;
}

export function describeLock(lockFile: string): string {
  const owner = readLock(lockFile);
  if (owner === undefined) return "free";
  return ownerIsAlive(owner, readBootId(), linuxProcTable)
    ? `held by process ${owner.pid} since ${owner.acquiredAt}`
    : `left behind by process ${owner.pid}, which is gone; the next start takes it over`;
}

export function examine(stateFolder: string, lockFile: string, env: NodeJS.ProcessEnv): DoctorReport {
  const machine = readMachine(stateFolder);
  const lock = machine.platform === "linux" ? describeLock(lockFile) : "not checked";
  return diagnose({ machine, lock, missing: missingVariables(env) });
}

export function diagnose({ machine, lock, missing }: DoctorFacts): DoctorReport {
  const problems = judgeMachine(machine);
  if (missing.length > 0) problems.push(`missing environment variables: ${missing.join(", ")}`);
  return {
    healthy: problems.length === 0,
    lines: [
      `Platform: ${machine.platform}`,
      `Node: ${machine.nodeVersion}`,
      `Lock: ${lock}`,
      `Free disk: ${machine.freeDisk} MiB`,
      `Available memory: ${machine.availableMemory} MiB`,
      ...problems.map((problem) => `Problem: ${problem}`),
      problems.length === 0 ? "Everything is ready." : `${problems.length} problem(s) found.`,
    ],
  };
}
