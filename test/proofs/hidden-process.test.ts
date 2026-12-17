import assert from "node:assert/strict";
import { join } from "node:path";
import { before, test, type TestContext } from "node:test";
import { disableTelemetry } from "../../src/config/telemetry.js";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { runOutsideCommand } from "../../src/omega/command-runner.js";
import { findProcesses, type AttemptTarget, type ProcessMatch } from "../../src/process/find-processes.js";
import { linuxProcTable } from "../../src/process/proc-table.js";
import { stopProcesses } from "../../src/process/stop-processes.js";
import { killHard, startChild } from "../support/child.js";
import { tempFolder } from "../support/files.js";
import { hiddenCommand } from "../support/hidden-command.js";
import { waitUntil } from "../support/wait.js";

const CREW = new URL("./hidden-crew.js", import.meta.url);

const scan = (target: AttemptTarget): readonly ProcessMatch[] => findProcesses(target, { table: linuxProcTable }).matches;

function hiddenMatch(target: AttemptTarget): ProcessMatch | undefined {
  return scan(target).find(
    (match) =>
      match.reason === "command_line" &&
      linuxProcTable.environment(match.pid).kind === "hidden" &&
      linuxProcTable.workingDirectory(match.pid).kind === "hidden",
  );
}

async function assertStopped(target: AttemptTarget): Promise<void> {
  const found = hiddenMatch(target);
  assert.ok(found);
  const outcome = await stopProcesses(target);
  assert.ok(outcome.stopped.some((item) => item.pid === found.pid && item.startTime === found.startTime));
  assert.deepEqual(outcome.survivors, []);
  assert.deepEqual(scan(target), []);
}

function newTarget(t: TestContext): AttemptTarget & { readonly folder: string } {
  const folder = tempFolder(t, "hidden");
  const attemptId = createAttemptId();
  const target = { folder, attemptId, worktree: join(folder, attemptId) };
  t.after(() => stopProcesses(target));
  return target;
}

before(() => disableTelemetry());

test("a process that hides itself is found by its command line and stopped", async (t) => {
  const target = newTarget(t);
  const run = runOutsideCommand(hiddenCommand(target.folder, target.attemptId));
  await waitUntil("the hidden process is found", () => hiddenMatch(target) !== undefined);
  await assertStopped(target);
  await run;
});

test("a process that hides itself is still found and stopped after the crew is killed", async (t) => {
  const target = newTarget(t);
  const crew = startChild(t, CREW, [target.folder, target.attemptId]);
  await waitUntil("the hidden process is found", () => hiddenMatch(target) !== undefined);
  await killHard(crew);
  await assertStopped(target);
});
