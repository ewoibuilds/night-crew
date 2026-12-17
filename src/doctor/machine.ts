import { existsSync, statfsSync } from "node:fs";
import { freemem } from "node:os";
import { dirname } from "node:path";

const MIB = 1024 * 1024;
const MIN_FREE_DISK_MIB = 512;
const MIN_FREE_MEMORY_MIB = 256;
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

export const freeMemoryMib = (): number => Math.floor(freemem() / MIB);

export interface MachineFacts {
  readonly platform: string;
  readonly nodeVersion: string;
  readonly freeDisk: number;
  readonly freeMemory: number;
}

export function readMachine(stateFolder: string): MachineFacts {
  return {
    platform: process.platform,
    nodeVersion: process.versions.node,
    freeDisk: freeDiskMib(stateFolder),
    freeMemory: freeMemoryMib(),
  };
}

export function judgeMachine({ platform, nodeVersion, freeDisk, freeMemory }: MachineFacts): string[] {
  const problems: string[] = [];
  if (platform !== "linux") problems.push(`Night Crew needs Linux, because it finds leftover processes in /proc. This is ${platform}`);
  if (!nodeIsSupported(nodeVersion)) problems.push(`Node ${nodeVersion} is too old, ${MIN_NODE.join(".")} or later is needed`);
  if (freeDisk < MIN_FREE_DISK_MIB) problems.push(`only ${freeDisk} MiB of disk is free, ${MIN_FREE_DISK_MIB} are needed`);
  if (freeMemory < MIN_FREE_MEMORY_MIB) problems.push(`only ${freeMemory} MiB of memory is free, ${MIN_FREE_MEMORY_MIB} are needed`);
  return problems;
}

export const machineProblems = (stateFolder: string): string[] => judgeMachine(readMachine(stateFolder));
