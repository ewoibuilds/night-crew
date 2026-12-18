import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { CrewEvent, PendingEvent } from "../store/outbox.js";
import type { Clock } from "../util/clock.js";
import { safePath } from "../util/safe-path.js";
import { hashLine, parseLine, toLine } from "./chain.js";
import { hourFile, listLogFiles, readCompleteLines } from "./log-files.js";
import { recordFiles, unpin } from "./manifest.js";
import { maskValues, type Mask } from "./mask.js";
import { cutTornLine, type LogRepair } from "./repair.js";
import { verifyLog } from "./verify.js";

const LINES_PER_SYNC = 5;
const FILES_SEARCHED_ON_RESTART = 2;

export class LogDamagedError extends Error {
  override readonly name = "LogDamagedError";
}

/** The only writer of the run log. The single-instance lock must be held before it is opened. */
export class RunLog {
  readonly repair: LogRepair | undefined;
  private file: string | undefined;
  private handle: number | undefined;
  private lastHash: string;
  private unsynced = 0;

  constructor(
    readonly root: string,
    private readonly mask: Mask,
    private readonly clock: Pick<Clock, "now">,
  ) {
    this.repair = cutTornLine(root);
    const check = verifyLog(root);
    if (check.problems.length > 0) throw new LogDamagedError(`The run log is damaged: ${check.problems.join("; ")}`);
    this.lastHash = check.lastHash;
    this.file = listLogFiles(root).at(-1);
  }

  append(event: CrewEvent, changeId?: number): void {
    const handle = this.currentHandle();
    const line = toLine(maskValues(event, this.mask), this.lastHash, changeId);
    writeSync(handle, `${line}\n`);
    this.lastHash = hashLine(line);
    this.unsynced += 1;
    if (this.unsynced >= LINES_PER_SYNC) this.flush();
  }

  /** Which of these saved changes already have their line, for a crash between writing it and marking it. */
  alreadyWritten(pending: readonly PendingEvent[]): Set<number> {
    const wanted = new Map(pending.map(({ id, event }) => [id, event.runId]));
    const found = new Set<number>();
    if (wanted.size === 0) return found;
    for (const file of listLogFiles(this.root).slice(-FILES_SEARCHED_ON_RESTART)) {
      for (const line of readCompleteLines(this.root, file).map(parseLine)) {
        if (line?.change_id !== undefined && wanted.get(line.change_id) === line.run_id) found.add(line.change_id);
      }
    }
    return found;
  }

  flush(): void {
    if (this.handle !== undefined && this.unsynced > 0) fsyncSync(this.handle);
    this.unsynced = 0;
  }

  /** Closes the log and pins every file in the manifest, the newest included. */
  close(): void {
    this.closeHandle();
    recordFiles(this.root);
  }

  private closeHandle(): void {
    this.flush();
    if (this.handle !== undefined) closeSync(this.handle);
    this.handle = undefined;
  }

  private currentHandle(): number {
    const hour = hourFile(this.clock.now());
    // A wall clock that steps back must not reopen an hour that is already closed.
    const wanted = this.file !== undefined && this.file > hour ? this.file : hour;
    if (this.handle !== undefined && wanted === this.file) return this.handle;
    this.closeHandle();
    // The start checked this file against its pin. It is written again now, so the pin is taken again at close.
    unpin(this.root, wanted);
    const path = safePath(this.root, wanted);
    mkdirSync(dirname(path), { recursive: true });
    this.handle = openSync(path, "a", 0o644);
    this.file = wanted;
    recordFiles(this.root, wanted);
    return this.handle;
  }
}
