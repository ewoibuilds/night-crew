import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { OutsideCommand } from "../../src/omega/command-runner.js";

function systemSleep(): string {
  const folders = (process.env["PATH"] ?? "").split(delimiter);
  const found = folders.map((folder) => join(folder, "sleep")).find((file) => existsSync(file));
  if (found === undefined) throw new Error("No sleep program on PATH.");
  return found;
}

/**
 * Linux hides the environment and folder of a process whose program file its user may run but not read.
 * `env` replaces itself with the copy, so the hidden process keeps the attempt id on its command line.
 */
export function hiddenCommand(folder: string, attemptId: string): OutsideCommand {
  const worktree = join(folder, attemptId);
  mkdirSync(worktree, { recursive: true });
  const program = join(worktree, "sleep");
  if (!existsSync(program)) {
    copyFileSync(systemSleep(), program);
    chmodSync(program, 0o111);
  }
  return { attemptId, role: "fixer", command: "env", args: [program, "120"], worktree, timeoutMs: 120_000 };
}
