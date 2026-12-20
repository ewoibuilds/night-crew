import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FIRST_HASH, hashLine, type LogLine } from "../../src/runlog/chain.js";
import { hourFile } from "../../src/runlog/log-files.js";

/** A new runs folder in the temp folder, holding `lines` in its hour files with a whole hash chain. */
export function runsFolderWith(lines: readonly LogLine[], prefix = "runs-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  let hash = FIRST_HASH;
  for (const line of lines) {
    const text = JSON.stringify({ ...line, prev_hash: hash });
    const file = join(root, hourFile(new Date(line.time)));
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${text}\n`);
    hash = hashLine(text);
  }
  return root;
}
