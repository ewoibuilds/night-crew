import { ATTEMPT_ID_VARIABLE, containsWholeValue } from "../domain/attempt-id.js";
import type { ProcStat, ProcTable } from "./proc-table.js";

export interface ProcessIdentity {
  readonly pid: number;
  readonly startTime: string;
}

export type MatchReason = "environment" | "command_line" | "descendant";

export interface ProcessMatch extends ProcessIdentity {
  readonly reason: MatchReason;
}

export interface AttemptTarget {
  readonly attemptId: string;
  readonly worktree: string;
}

export interface ProcessScan {
  readonly matches: readonly ProcessMatch[];
  /** Works in the worktree or names it, without the attempt id: possibly the owner's own program, so never signalled. */
  readonly foreign: readonly ProcessIdentity[];
  /** Our own user's processes that hide themselves and do not name the attempt on their command line. */
  readonly undetermined: readonly ProcessIdentity[];
}

interface ScanContext {
  readonly table: ProcTable;
  readonly target: AttemptTarget;
  readonly ownUid: number;
}

type Verdict = MatchReason | "foreign" | "undetermined" | "unrelated";

export function isRunning(stat: ProcStat | undefined): stat is ProcStat {
  return stat !== undefined && stat.state !== "Z" && stat.state !== "X";
}

export function isSameProcess(table: ProcTable, identity: ProcessIdentity): boolean {
  const stat = table.stat(identity.pid);
  return isRunning(stat) && stat.startTime === identity.startTime;
}

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

const PATH_CHARACTER = /[\w./-]/;
const NAME_CHARACTER = /[\w.-]/;

/** True when `text` names `folder` or something inside it, and not a longer name such as `job-1-2` for `job-1`. */
function namesFolder(text: string, folder: string): boolean {
  if (folder === "") return false;
  for (let at = text.indexOf(folder); at !== -1; at = text.indexOf(folder, at + 1)) {
    const before = text.charAt(at - 1);
    const after = text.charAt(at + folder.length);
    if (!PATH_CHARACTER.test(before) && !NAME_CHARACTER.test(after)) return true;
  }
  return false;
}

function judge({ table, target, ownUid }: ScanContext, pid: number): Verdict {
  // Read in this order, because a process that is still starting gets its command line and environment together.
  const commandLine = table.commandLine(pid);
  const environment = table.environment(pid);
  if (environment.kind === "text") {
    const marker = `${ATTEMPT_ID_VARIABLE}=${target.attemptId}`;
    if (environment.value.split("\0").includes(marker)) return "environment";
  }
  const words = commandLine.kind === "text" ? commandLine.value : "";
  if (containsWholeValue(words, target.attemptId)) {
    // The crew gives every command the id in its environment. Readable and without it means somebody else started it.
    return environment.kind === "hidden" ? "command_line" : "foreign";
  }

  const folder = table.workingDirectory(pid);
  const worksInside = folder.kind === "text" && isInside(folder.value, target.worktree);
  if (worksInside || namesFolder(words, target.worktree)) return "foreign";
  const hidden = [environment, commandLine, folder].some((text) => text.kind === "hidden");
  return hidden && table.ownerUid(pid) === ownUid ? "undetermined" : "unrelated";
}

function selfAndAncestors(stats: ReadonlyMap<number, ProcStat>, selfPid: number): Set<number> {
  const protectedPids = new Set<number>();
  for (let pid = selfPid; pid > 0 && !protectedPids.has(pid); pid = stats.get(pid)?.parentPid ?? 0) {
    protectedPids.add(pid);
  }
  return protectedPids;
}

export interface FindProcessesOptions {
  readonly table: ProcTable;
  /** Processes found earlier. Their children still count after a parent has died. */
  readonly known?: readonly ProcessIdentity[];
  readonly selfPid?: number;
  readonly ownUid?: number;
}

export function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Finding processes needs Linux.");
  return uid;
}

export function findProcesses(target: AttemptTarget, options: FindProcessesOptions): ProcessScan {
  const { table, known = [], selfPid = process.pid, ownUid = currentUid() } = options;
  const stats = new Map<number, ProcStat>();
  for (const pid of table.pids()) {
    const stat = table.stat(pid);
    if (isRunning(stat)) stats.set(pid, stat);
  }
  const skipped = selfAndAncestors(stats, selfPid);
  const reasons = new Map<number, MatchReason>();
  const foreign: ProcStat[] = [];
  const undetermined: ProcStat[] = [];

  for (const stat of stats.values()) {
    if (skipped.has(stat.pid)) continue;
    if (known.some((item) => item.pid === stat.pid && item.startTime === stat.startTime)) {
      reasons.set(stat.pid, "descendant");
      continue;
    }
    const verdict = judge({ table, target, ownUid }, stat.pid);
    if (verdict === "foreign") foreign.push(stat);
    else if (verdict === "undetermined") undetermined.push(stat);
    else if (verdict !== "unrelated") reasons.set(stat.pid, verdict);
  }

  addDescendants(stats, reasons, skipped);
  const identity = ({ pid, startTime }: ProcStat): ProcessIdentity => ({ pid, startTime });
  return {
    matches: [...reasons].map(([pid, reason]) => ({ pid, startTime: stats.get(pid)?.startTime ?? "", reason })),
    foreign: foreign.filter((stat) => !reasons.has(stat.pid)).map(identity),
    undetermined: undetermined.filter((stat) => !reasons.has(stat.pid)).map(identity),
  };
}

function addDescendants(
  stats: ReadonlyMap<number, ProcStat>,
  reasons: Map<number, MatchReason>,
  skipped: ReadonlySet<number>,
): void {
  const queue = [...reasons.keys()];
  for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
    for (const stat of stats.values()) {
      if (stat.parentPid !== parent || reasons.has(stat.pid) || skipped.has(stat.pid)) continue;
      reasons.set(stat.pid, "descendant");
      queue.push(stat.pid);
    }
  }
}
