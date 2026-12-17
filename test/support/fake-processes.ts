import type { ProcessLayer } from "../../src/process/stop-processes.js";
import type { ProcTable, ProcText } from "../../src/process/proc-table.js";

export interface FakeProcess {
  readonly pid: number;
  readonly parentPid?: number;
  readonly startTime?: string;
  readonly uid?: number;
  readonly environment?: string;
  readonly commandLine?: string;
  readonly folder?: string;
  /** Like a running Tirion: its environment and folder cannot be read. */
  readonly hidden?: boolean;
  readonly survives?: readonly NodeJS.Signals[];
}

export const OWN_UID = 1000;
export const SELF_PID = 500;

const GONE: ProcText = { kind: "gone" };
const HIDDEN: ProcText = { kind: "hidden" };

/** Process ids and signals that exist only in memory, for cases that cannot be made safely on a real system. */
export class FakeProcesses implements ProcessLayer {
  readonly signals: string[] = [];
  readonly ownUid = OWN_UID;
  readonly selfPid = SELF_PID;
  readonly table: ProcTable;
  private readonly processes = new Map<number, FakeProcess>();

  constructor(processes: readonly FakeProcess[]) {
    for (const item of processes) this.processes.set(item.pid, item);
    const text = (pid: number, pick: (item: FakeProcess) => ProcText): ProcText => {
      const item = this.processes.get(pid);
      return item === undefined ? GONE : pick(item);
    };
    this.table = {
      pids: () => [...this.processes.keys()],
      stat: (pid) => {
        const item = this.processes.get(pid);
        if (item === undefined) return undefined;
        return { pid, parentPid: item.parentPid ?? 1, state: "S", startTime: item.startTime ?? `start-${pid}` };
      },
      ownerUid: (pid) => {
        const item = this.processes.get(pid);
        return item === undefined ? undefined : (item.uid ?? OWN_UID);
      },
      environment: (pid) =>
        text(pid, (item) => (item.hidden === true ? HIDDEN : { kind: "text", value: item.environment ?? "" })),
      commandLine: (pid) => text(pid, (item) => ({ kind: "text", value: item.commandLine ?? "" })),
      workingDirectory: (pid) =>
        text(pid, (item) => (item.hidden === true ? HIDDEN : { kind: "text", value: item.folder ?? "/" })),
    };
  }

  readonly signal = (pid: number, signal: NodeJS.Signals): void => {
    this.signals.push(`${signal} ${pid}`);
    if (this.processes.get(pid)?.survives?.includes(signal) !== true) this.processes.delete(pid);
  };

  readonly sleep = async (): Promise<void> => undefined;

  replace(process: FakeProcess): void {
    this.processes.set(process.pid, process);
  }
}
