import { existsSync, readFileSync, statfsSync } from "node:fs";
import { freemem } from "node:os";
import { dirname } from "node:path";

const MIB = 1024 * 1024;
const MIN_FREE_DISK_MIB = 512;
const MIN_AVAILABLE_MEMORY_MIB = 256;
const KIB_PER_MIB = 1024;
const MIN_NODE = [22, 18] as const;

export function nodeIsSupported(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

export function freeDiskMib(folder: string): number {
  const existing = existsSync(folder) ? folder : dirname(folder);
  const { bavail, bsize } = statfsSync(existing);
  return Math.floor((bavail * bsize) / MIB);
}

/** Reads `MemAvailable` from the text of `/proc/meminfo`, in MiB. Undefined when the line is missing or not a number. */
export function parseMemAvailableMib(meminfo: string): number | undefined {
  const found = /^MemAvailable:[ \t]*(\d+)[ \t]+kB[ \t]*$/m.exec(meminfo);
  return found?.[1] === undefined ? undefined : Math.floor(Number(found[1]) / KIB_PER_MIB);
}

function readMeminfo(): string {
  try {
    return readFileSync("/proc/meminfo", "utf8");
  } catch {
    return "";
  }
}

/**
 * The memory a new process can use without swapping. On Linux that is `MemAvailable`, which counts the page cache that
 * can be freed. `os.freemem()` leaves the cache out, so it is only the fallback where `/proc/meminfo` cannot be read.
 */
export const availableMemoryMib = (meminfo: string = readMeminfo()): number =>
  parseMemAvailableMib(meminfo) ?? Math.floor(freemem() / MIB);

export interface MachineFacts {
  readonly platform: string;
  readonly nodeVersion: string;
  readonly freeDisk: number;
  readonly availableMemory: number;
}

export function readMachine(stateFolder: string): MachineFacts {
  return {
    platform: process.platform,
    nodeVersion: process.versions.node,
    freeDisk: freeDiskMib(stateFolder),
    availableMemory: availableMemoryMib(),
  };
}

export function judgeMachine({ platform, nodeVersion, freeDisk, availableMemory }: MachineFacts): string[] {
  const problems: string[] = [];
  if (platform !== "linux") problems.push(`Night Crew needs Linux, because it finds leftover processes in /proc. This is ${platform}`);
  if (!nodeIsSupported(nodeVersion)) problems.push(`Node ${nodeVersion} is too old, ${MIN_NODE.join(".")} or later is needed`);
  if (freeDisk < MIN_FREE_DISK_MIB) problems.push(`only ${freeDisk} MiB of disk is free, ${MIN_FREE_DISK_MIB} are needed`);
  if (availableMemory < MIN_AVAILABLE_MEMORY_MIB) {
    problems.push(`only ${availableMemory} MiB of memory is available, ${MIN_AVAILABLE_MEMORY_MIB} are needed`);
  }
  return problems;
}

export const machineProblems = (stateFolder: string): string[] => judgeMachine(readMachine(stateFolder));
