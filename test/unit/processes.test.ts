import assert from "node:assert/strict";
import { test } from "node:test";
import { ATTEMPT_ID_VARIABLE, containsWholeValue, createAttemptId } from "../../src/domain/attempt-id.js";
import { findProcesses, type ProcessScan } from "../../src/process/find-processes.js";
import { parseOwnerUid, parseStat } from "../../src/process/proc-table.js";
import { stopProcesses, type StopLimits } from "../../src/process/stop-processes.js";
import { FakeProcesses, OWN_UID, SELF_PID, type FakeProcess } from "../support/fake-processes.js";

const attemptId = createAttemptId();
const worktree = `/worktrees/${attemptId}`;
const target = { attemptId, worktree };
const LIMITS: StopLimits = { termGraceMs: 300, killGraceMs: 300, pollMs: 100 };
const marked = `PATH=/bin\0${ATTEMPT_ID_VARIABLE}=${attemptId}\0`;

function scan(...processes: FakeProcess[]): ProcessScan {
  const { table } = new FakeProcesses(processes);
  return findProcesses(target, { table, selfPid: SELF_PID, ownUid: OWN_UID });
}

const pids = (items: readonly { readonly pid: number }[]): number[] => items.map((item) => item.pid);

test("a process matches by its environment, or by its command line when it hides its environment", () => {
  const { matches } = scan(
    { pid: 10, environment: marked },
    { pid: 11, hidden: true, commandLine: `tirion\0--cd\0${worktree}\0` },
    { pid: 12, hidden: true, commandLine: `tool\0--out=/results/${attemptId}.json\0` },
    { pid: 13, commandLine: "vim\0notes.txt\0" },
  );
  assert.deepEqual(
    matches.map(({ pid, reason }) => [pid, reason]),
    [
      [10, "environment"],
      [11, "command_line"],
      [12, "command_line"],
    ],
  );
});

test("a process that hides itself matches by its command line", () => {
  const { matches, undetermined } = scan(
    { pid: 10, hidden: true, commandLine: `tirion\0--cd\0${worktree}\0` },
    { pid: 11, hidden: true, commandLine: "tirion\0" },
    { pid: 12, hidden: true, commandLine: "init\0", uid: 0 },
  );
  assert.deepEqual(pids(matches), [10]);
  assert.deepEqual(pids(undetermined), [11]);
});

test("all descendants of a match are included, also through processes that carry no id", () => {
  const { matches } = scan(
    { pid: 10, environment: marked },
    { pid: 11, parentPid: 10 },
    { pid: 12, parentPid: 11, hidden: true },
    { pid: 13, parentPid: 1 },
  );
  assert.deepEqual(pids(matches), [10, 11, 12]);
});

test("one attempt never matches another, even when an id is part of a longer one", () => {
  assert.equal(containsWholeValue(`/w/${attemptId}/file`, attemptId), true);
  assert.equal(containsWholeValue(`/w/${attemptId}0/file`, attemptId), false);
  assert.equal(containsWholeValue(`/w/x${attemptId}`, attemptId), false);
  const { matches } = scan(
    { pid: 10, commandLine: `tool\0${createAttemptId()}\0` },
    { pid: 11, environment: `${marked.slice(0, -1)}0\0` },
  );
  assert.deepEqual(matches, []);
});

test("the crew and the processes above it are never matched", () => {
  const { matches } = scan(
    { pid: SELF_PID, parentPid: 400, commandLine: `node\0${attemptId}\0` },
    { pid: 400, parentPid: 1, commandLine: `sh\0${attemptId}\0` },
  );
  assert.deepEqual(matches, []);
});

test("a process in the worktree without the id is reported and not signalled", async () => {
  const layer = new FakeProcesses([{ pid: 10, folder: `${worktree}/src` }, { pid: 11, folder: `${worktree}-other` }]);
  const outcome = await stopProcesses(target, layer, LIMITS);
  assert.deepEqual(pids(outcome.foreign), [10]);
  assert.deepEqual(layer.signals, []);
});

test("a process that ignores SIGTERM gets SIGKILL", async () => {
  const layer = new FakeProcesses([{ pid: 10, environment: marked, survives: ["SIGTERM"] }]);
  const outcome = await stopProcesses(target, layer, LIMITS);
  assert.deepEqual(layer.signals, ["SIGTERM 10", "SIGKILL 10"]);
  assert.deepEqual(pids(outcome.stopped), [10]);
  assert.deepEqual(outcome.survivors, []);
});

test("a process that cannot be stopped is reported as a survivor", async () => {
  const layer = new FakeProcesses([{ pid: 10, environment: marked, survives: ["SIGTERM", "SIGKILL"] }]);
  const outcome = await stopProcesses(target, layer, LIMITS);
  assert.deepEqual(pids(outcome.survivors), [10]);
  assert.deepEqual(outcome.stopped, []);
});

test("a process of another user is never signalled", async () => {
  const layer = new FakeProcesses([{ pid: 10, hidden: true, commandLine: `tool\0${attemptId}\0`, uid: 0 }]);
  const outcome = await stopProcesses(target, layer, LIMITS);
  assert.deepEqual(layer.signals, []);
  assert.deepEqual(pids(outcome.survivors), [10]);
});

test("a pid that was reused between the scan and the signal is not signalled", async () => {
  const layer = new FakeProcesses([{ pid: 10, environment: marked }]);
  const { ownerUid } = layer.table;
  const reusing = {
    ...layer,
    table: {
      ...layer.table,
      ownerUid: (pid: number) => {
        layer.replace({ pid: 10, startTime: "later", commandLine: "unrelated\0" });
        return ownerUid(pid);
      },
    },
  };
  await stopProcesses(target, reusing, LIMITS);
  assert.deepEqual(layer.signals, []);
});

test("a command name with spaces and brackets does not shift the fields of stat", () => {
  const fields = ["S", "42", ...Array.from({ length: 17 }, () => "0"), "98765", "0"].join(" ");
  assert.deepEqual(parseStat(7, `7 (odd ) name (x)) ${fields}`), {
    pid: 7,
    parentPid: 42,
    state: "S",
    startTime: "98765",
  });
  assert.equal(parseStat(7, "7 (short) S 1"), undefined);
  assert.equal(parseOwnerUid("Name:\tx\nUid:\t1000\t0\t0\t0\n"), 1000);
});
