import { closeSync, fsyncSync, ftruncateSync, openSync, readFileSync } from "node:fs";
import { safePath } from "../util/safe-path.js";
import { listLogFiles } from "./log-files.js";

export interface LogRepair {
  readonly file: string;
  readonly bytesCut: number;
}

/** A crash can leave half a line at the end of the newest file. Only that half line is cut. */
export function cutTornLine(root: string): LogRepair | undefined {
  const file = listLogFiles(root).at(-1);
  if (file === undefined) return undefined;
  const path = safePath(root, file);
  const content = readFileSync(path);
  const keep = content.lastIndexOf(0x0a) + 1;
  if (keep === content.length) return undefined;
  const handle = openSync(path, "r+");
  try {
    ftruncateSync(handle, keep);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  return { file, bytesCut: content.length - keep };
}
