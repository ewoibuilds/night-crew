import { readFileSync } from "node:fs";
import { linuxProcTable, type ProcTable } from "./proc-table.js";

export interface HostProcess {
  readonly pid: number;
  readonly startTime: string;
  /** Start times count from boot, so they only compare within one boot. */
  readonly bootId: string;
}

export function readBootId(): string {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

export function ownProcess(table: ProcTable = linuxProcTable): HostProcess {
  const stat = table.stat(process.pid);
  if (stat === undefined) throw new Error("Cannot read this process in /proc. Night Crew needs Linux.");
  return { pid: stat.pid, startTime: stat.startTime, bootId: readBootId() };
}
