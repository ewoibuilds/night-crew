import { isAbsolute, relative, sep } from "node:path";
import { STOP_EXIT_CODES } from "../domain/stop-reasons.js";
import type { Mask } from "../runlog/mask.js";
import { writeFileAtomic } from "../util/atomic-file.js";
import type { Clock } from "../util/clock.js";
import { safePath } from "../util/safe-path.js";

export interface LastResortOptions {
  readonly runsFolder: string;
  readonly mask: Mask;
  readonly clock: Pick<Clock, "now">;
  /** Adds the incident to the log and flushes it. */
  readonly logIncident: (incidentFile: string, message: string) => void;
  readonly writeReport: () => void;
  readonly exit?: (code: number) => void;
}

/** The path to show a person: from the current folder when the file lies inside it, else absolute. */
export function shownPath(file: string): string {
  const fromHere = relative(process.cwd(), file);
  if (fromHere === "" || fromHere === ".." || fromHere.startsWith(`..${sep}`) || isAbsolute(fromHere)) return file;
  return fromHere;
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/**
 * Runs its duties one by one, so a failing one does not stop the next. It never changes a job state:
 * the next start finds the jobs as they were and decides from evidence.
 */
export function handleIncident(error: unknown, options: LastResortOptions): void {
  const { runsFolder, mask, clock, logIncident, writeReport } = options;
  const time = clock.now().toISOString();
  const incidentFile = `${time.slice(0, 10)}/incident-${time.slice(11, 19).replaceAll(":", "")}-${process.pid}.json`;
  const problems: string[] = [];
  const attempt = (duty: string, work: () => void): void => {
    try {
      work();
    } catch (failure) {
      problems.push(mask(`${duty}: ${describe(failure)}`));
    }
  };
  const message = mask(describe(error));
  const savedTo = safePath(runsFolder, incidentFile);
  const save = (): void => writeFileAtomic(savedTo, `${JSON.stringify({ time, message, problems }, null, 2)}\n`);

  attempt("log", () => logIncident(incidentFile, message));
  attempt("incident file", save);
  attempt("report", writeReport);
  if (problems.length > 0) attempt("incident file", save);
  attempt("terminal", () => process.stderr.write(`Night Crew stopped on an unexpected error. See ${shownPath(savedTo)}\n`));
}

/** Returns a function that removes the handlers again. */
export function installLastResort(options: LastResortOptions): () => void {
  const { exit = (code: number) => process.exit(code) } = options;
  let handling = false;
  const handler = (error: unknown): void => {
    if (handling) return;
    handling = true;
    try {
      handleIncident(error, options);
    } finally {
      exit(STOP_EXIT_CODES.fatal);
    }
  };
  process.on("uncaughtException", handler);
  process.on("unhandledRejection", handler);
  return () => {
    process.off("uncaughtException", handler);
    process.off("unhandledRejection", handler);
  };
}
