import { readFileSync } from "node:fs";
import { safePath } from "../util/safe-path.js";
import { FIRST_HASH, hashLine, parseLine } from "./chain.js";
import { listLogFiles } from "./log-files.js";
import { fileHash, readManifest } from "./manifest.js";

export interface LogCheck {
  readonly files: number;
  readonly lines: number;
  readonly lastHash: string;
  readonly problems: readonly string[];
  /** Facts that are not problems, such as a newest file that is not pinned yet. */
  readonly notes: readonly string[];
}

export function verifyLog(root: string): LogCheck {
  const files = listLogFiles(root);
  const manifest = readManifest(root);
  const problems: string[] = [];
  let lines = 0;
  let lastHash = FIRST_HASH;

  for (const file of files) {
    const parts = readFileSync(safePath(root, file), "utf8").split("\n");
    if (parts.pop() !== "") problems.push(`${file}: the last line is incomplete`);
    for (const [index, text] of parts.entries()) {
      const line = parseLine(text);
      if (line === undefined) problems.push(`${file}:${index + 1}: not a log line`);
      else if (line.prev_hash !== lastHash) problems.push(`${file}:${index + 1}: the hash chain is broken`);
      lastHash = hashLine(text);
      lines += 1;
    }
    const recorded = manifest[file];
    if (recorded !== undefined && recorded !== fileHash(root, file)) problems.push(`${file}: differs from the manifest`);
  }
  for (const file of Object.keys(manifest)) {
    if (!files.includes(file)) problems.push(`${file}: named in the manifest but missing`);
  }
  const newest = files.at(-1);
  const notes =
    newest === undefined || manifest[newest] !== undefined
      ? []
      : [`${newest}, the newest file, is not pinned: the log was not closed (a crash, or a crew that is running). Only the hash chain checks its lines.`];
  return { files: files.length, lines, lastHash, problems, notes };
}
