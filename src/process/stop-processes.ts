import { setTimeout as delay } from "node:timers/promises";
import {
  currentUid,
  findProcesses,
  isSameProcess,
  type AttemptTarget,
  type ProcessIdentity,
  type ProcessScan,
} from "./find-processes.js";
import { linuxProcTable, type ProcTable } from "./proc-table.js";

export interface ProcessLayer {
  readonly table: ProcTable;
  readonly signal: (pid: number, signal: NodeJS.Signals) => void;
  readonly sleep: (ms: number) => Promise<unknown>;
  readonly ownUid: number;
  readonly selfPid: number;
}

export interface StopLimits {
  readonly termGraceMs: number;
  readonly killGraceMs: number;
  readonly pollMs: number;
}

export interface StopOutcome {
  readonly stopped: readonly ProcessIdentity[];
  readonly survivors: readonly ProcessIdentity[];
  readonly foreign: readonly ProcessIdentity[];
  readonly undetermined: readonly ProcessIdentity[];
}

export const DEFAULT_STOP_LIMITS: StopLimits = { termGraceMs: 10_000, killGraceMs: 5_000, pollMs: 100 };

export function linuxProcessLayer(): ProcessLayer {
  return {
    table: linuxProcTable,
    signal: (pid, signal) => process.kill(pid, signal),
    sleep: (ms) => delay(ms),
    ownUid: currentUid(),
    selfPid: process.pid,
  };
}

class ProcessStopper {
  private readonly seen = new Map<string, ProcessIdentity>();
  private last: ProcessScan = { matches: [], foreign: [], undetermined: [] };

  constructor(
    private readonly target: AttemptTarget,
    private readonly layer: ProcessLayer,
    private readonly limits: StopLimits,
  ) {}

  async stop(): Promise<StopOutcome> {
    if (!(await this.confirmedGone())) {
      this.signalAll("SIGTERM");
      if (!(await this.goneWithin(this.limits.termGraceMs))) {
        await this.goneWithin(this.limits.killGraceMs, () => this.signalAll("SIGKILL"));
      }
    }
    const survivors = this.last.matches.map(({ pid, startTime }) => ({ pid, startTime }));
    const alive = new Set(survivors.map((item) => item.pid));
    return {
      stopped: [...this.seen.values()].filter((item) => !alive.has(item.pid)),
      survivors,
      foreign: this.last.foreign,
      undetermined: this.last.undetermined,
    };
  }

  private scan(): boolean {
    const { table, selfPid, ownUid } = this.layer;
    this.last = findProcesses(this.target, { table, selfPid, ownUid, known: [...this.seen.values()] });
    for (const { pid, startTime } of this.last.matches) this.seen.set(`${pid}:${startTime}`, { pid, startTime });
    return this.last.matches.length === 0;
  }

  /** One empty scan can miss a process that forked while /proc was being read, so two in a row are needed. */
  private async confirmedGone(): Promise<boolean> {
    if (!this.scan()) return false;
    await this.layer.sleep(this.limits.pollMs);
    return this.scan();
  }

  private async goneWithin(graceMs: number, beforeEachCheck?: () => void): Promise<boolean> {
    const rounds = Math.max(1, Math.ceil(graceMs / this.limits.pollMs));
    for (let round = 0; round < rounds; round += 1) {
      beforeEachCheck?.();
      await this.layer.sleep(this.limits.pollMs);
      if (await this.confirmedGone()) return true;
    }
    return false;
  }

  private signalAll(signal: NodeJS.Signals): void {
    const { table, ownUid } = this.layer;
    for (const match of this.last.matches) {
      if (table.ownerUid(match.pid) !== ownUid || !isSameProcess(table, match)) continue;
      try {
        this.layer.signal(match.pid, signal);
      } catch {
        // The next scan decides whether the process is gone or still has to be reported as a survivor.
      }
    }
  }
}

export function stopProcesses(
  target: AttemptTarget,
  layer: ProcessLayer = linuxProcessLayer(),
  limits: StopLimits = DEFAULT_STOP_LIMITS,
): Promise<StopOutcome> {
  return new ProcessStopper(target, layer, limits).stop();
}
