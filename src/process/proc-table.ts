import { readdirSync, readFileSync, readlinkSync } from "node:fs";

export type ProcText =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "hidden" }
  | { readonly kind: "gone" };

export interface ProcStat {
  readonly pid: number;
  readonly parentPid: number;
  readonly state: string;
  /** Clock ticks since boot. With the pid it names one process, even after the pid is reused. */
  readonly startTime: string;
}

export interface ProcTable {
  pids(): number[];
  stat(pid: number): ProcStat | undefined;
  ownerUid(pid: number): number | undefined;
  environment(pid: number): ProcText;
  commandLine(pid: number): ProcText;
  workingDirectory(pid: number): ProcText;
}

const GONE_CODES = new Set(["ENOENT", "ESRCH"]);

function read(reader: () => string): ProcText {
  try {
    return { kind: "text", value: reader() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    return { kind: GONE_CODES.has(code) ? "gone" : "hidden" };
  }
}

export function parseStat(pid: number, text: string): ProcStat | undefined {
  // The command name may hold spaces and brackets, so the fields start after the last bracket.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const [state, parent] = fields;
  const startTime = fields[19];
  if (state === undefined || parent === undefined || startTime === undefined) return undefined;
  return { pid, parentPid: Number(parent), state, startTime };
}

export function parseOwnerUid(status: string): number | undefined {
  const match = /^Uid:\s+(\d+)/m.exec(status);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

export const linuxProcTable: ProcTable = {
  pids: () => readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number),
  stat: (pid) => {
    const text = read(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
    return text.kind === "text" ? parseStat(pid, text.value) : undefined;
  },
  ownerUid: (pid) => {
    const text = read(() => readFileSync(`/proc/${pid}/status`, "utf8"));
    return text.kind === "text" ? parseOwnerUid(text.value) : undefined;
  },
  environment: (pid) => read(() => readFileSync(`/proc/${pid}/environ`, "utf8")),
  commandLine: (pid) => read(() => readFileSync(`/proc/${pid}/cmdline`, "utf8")),
  workingDirectory: (pid) => read(() => readlinkSync(`/proc/${pid}/cwd`)),
};
