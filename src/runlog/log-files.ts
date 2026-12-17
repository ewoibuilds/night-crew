import { existsSync, readdirSync, readFileSync } from "node:fs";
import { safePath } from "../util/safe-path.js";
import { parseLine, type LogLine } from "./chain.js";

const DATE_FOLDER = /^\d{4}-\d{2}-\d{2}$/;
const HOUR_FILE = /^\d{2}\.jsonl$/;

/** The UTC hour as `<date>/<hour>.jsonl`. These names sort in time order. */
export const hourFile = (time: Date): string => {
  const text = time.toISOString();
  return `${text.slice(0, 10)}/${text.slice(11, 13)}.jsonl`;
};

export function listLogFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const dates = readdirSync(root).filter((name) => DATE_FOLDER.test(name));
  return dates
    .flatMap((date) =>
      readdirSync(safePath(root, date))
        .filter((name) => HOUR_FILE.test(name))
        .map((name) => `${date}/${name}`),
    )
    .sort((a, b) => a.localeCompare(b, "en"));
}

export function readCompleteLines(root: string, file: string): string[] {
  return readFileSync(safePath(root, file), "utf8").split("\n").slice(0, -1);
}

export function readEvents(root: string, runId?: string): LogLine[] {
  return listLogFiles(root)
    .flatMap((file) => readCompleteLines(root, file))
    .map(parseLine)
    .filter((line): line is LogLine => line !== undefined && (runId === undefined || line.run_id === runId));
}
