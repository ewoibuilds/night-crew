import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { DEFAULT_GIT } from "../../src/config/env.js";
import { readLines, tempFolder } from "./files.js";

/** The git program every test runs, by absolute path, never looked up through PATH. The crew's own default. */
export const GIT = DEFAULT_GIT;

export interface RecordingGit {
  /** An absolute path to give as NIGHTCREW_GIT. */
  readonly path: string;
  /** One line per run: the path it was started by, then its arguments. */
  readonly calls: () => string[];
}

/** A git that writes down each run, then runs the real one. It needs no PATH. */
export function recordingGit(t: TestContext): RecordingGit {
  const folder = tempFolder(t, "git");
  const path = join(folder, "recording-git");
  const log = join(folder, "calls");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> '${log}'\nexec '${GIT}' "$@"\n`);
  chmodSync(path, 0o755);
  return { path, calls: () => readLines(log) };
}
