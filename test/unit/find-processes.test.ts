import assert from "node:assert/strict";
import { test } from "node:test";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { assertNamesAttempt } from "../../src/omega/command-runner.js";
import { findProcesses, type ProcessScan } from "../../src/process/find-processes.js";
import { FakeProcesses, OWN_UID, SELF_PID, type FakeProcess } from "../support/fake-processes.js";

const attemptId = createAttemptId();
const target = { attemptId, worktree: "/worktrees/job-1" };

function scan(...processes: FakeProcess[]): ProcessScan {
  const { table } = new FakeProcesses(processes);
  return findProcesses(target, { table, selfPid: SELF_PID, ownUid: OWN_UID });
}

test("a process that names the worktree without the attempt id is foreign, not a match", () => {
  const { matches, foreign } = scan(
    { pid: 10, commandLine: "less\0/worktrees/job-1/core.py\0" },
    { pid: 11, commandLine: "vim\0/worktrees/job-1\0" },
    { pid: 12, commandLine: "pager\0/worktrees/job-1\0", hidden: true },
  );
  assert.deepEqual(matches, []);
  assert.deepEqual(foreign.map(({ pid }) => pid), [10, 11, 12]);
});

test("an editor on a worktree file is foreign, because its readable environment has no attempt id", () => {
  const own = { attemptId, worktree: `/worktrees/${attemptId}` };
  const { table } = new FakeProcesses([
    { pid: 10, commandLine: `vim\0${own.worktree}/core.py\0`, environment: "EDITOR=vim\0" },
    { pid: 11, commandLine: `tirion\0--cd\0${own.worktree}\0`, hidden: true },
  ]);
  const { matches, foreign } = findProcesses(own, { table, selfPid: SELF_PID, ownUid: OWN_UID });
  assert.deepEqual(matches.map(({ pid }) => pid), [11]);
  assert.deepEqual(foreign.map(({ pid }) => pid), [10]);
});

test("a folder whose name only starts like the worktree is unrelated", () => {
  const { matches, foreign } = scan(
    { pid: 10, commandLine: "less\0/worktrees/job-1-2/core.py\0" },
    { pid: 11, commandLine: "less\0/other/worktrees/job-1/core.py\0" },
    { pid: 12, folder: "/worktrees/job-1-2" },
  );
  assert.deepEqual(matches, []);
  assert.deepEqual(foreign, []);
});

test("a command is refused when its worktree path does not contain the attempt id", () => {
  const command = { attemptId, role: "fixer", args: [attemptId] } as const;
  assert.throws(() => assertNamesAttempt({ ...command, worktree: "/worktrees/job-1" }), /attempt id in its path/);
  assert.doesNotThrow(() => assertNamesAttempt({ ...command, worktree: `/worktrees/${attemptId}` }));
});
