import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { disableTelemetry } from "../../src/config/telemetry.js";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { runOutsideCommand } from "../../src/omega/command-runner.js";
import { findProcesses } from "../../src/process/find-processes.js";
import { linuxProcTable } from "../../src/process/proc-table.js";
import { stopProcesses } from "../../src/process/stop-processes.js";
import { tempFolder } from "../support/files.js";
import { waitUntil } from "../support/wait.js";

const DETACHED_COMMAND = fileURLToPath(new URL("./detached-command.js", import.meta.url));

before(() => disableTelemetry());

test("a sandboxed command and its child in another session are found by attempt id and stopped", async (t) => {
  const attemptId = createAttemptId();
  const worktree = join(tempFolder(t, "detached"), attemptId);
  mkdirSync(worktree);
  const target = { attemptId, worktree };
  t.after(() => stopProcesses(target));

  const run = runOutsideCommand({
    attemptId,
    role: "verifier",
    command: process.execPath,
    args: [DETACHED_COMMAND, attemptId],
    worktree,
    timeoutMs: 60_000,
  });
  const scan = () => findProcesses(target, { table: linuxProcTable }).matches;
  await waitUntil("the command and its child are found", () => scan().length >= 2);

  const outcome = await stopProcesses(target);
  await run;
  assert.ok(outcome.stopped.length >= 2);
  assert.deepEqual(outcome.survivors, []);
  assert.deepEqual(scan(), []);
});

test("a command without its attempt id in an argument is refused", async (t) => {
  const attemptId = createAttemptId();
  const worktree = join(tempFolder(t, "unnamed"), attemptId);
  mkdirSync(worktree);
  await assert.rejects(
    runOutsideCommand({
      attemptId,
      role: "breaker",
      command: process.execPath,
      args: ["--version"],
      worktree,
      timeoutMs: 1_000,
    }),
    /must carry its attempt id in an argument/,
  );
});
