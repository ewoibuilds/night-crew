import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { ATTEMPT_ID_VARIABLE } from "../../src/domain/attempt-id.js";
import { findProcesses, type AttemptTarget } from "../../src/process/find-processes.js";
import { linuxProcTable } from "../../src/process/proc-table.js";
import { linuxProcessLayer, stopProcesses } from "../../src/process/stop-processes.js";
import { fakeAdapters, type FakeOptions } from "../fakes/adapters.js";
import { GOOD } from "../fakes/world.js";
import * as check from "../harness/assertions.js";
import { runToTheEnd, startCrew } from "../harness/pull-the-plug.js";
import { killHard } from "../support/child.js";
import { tempFolder } from "../support/files.js";
import { FAST_LIMITS, issue, TestNight } from "../support/night.js";
import { waitUntil } from "../support/wait.js";

type RealCommand = NonNullable<FakeOptions["realCommand"]>;

function oneJob(t: TestContext): TestNight {
  const night = new TestNight(tempFolder(t, "orphan"));
  night.world.create([{ issue: issue(1), script: GOOD }]);
  return night;
}

const scan = (target: AttemptTarget) => findProcesses(target, { table: linuxProcTable }).matches;

/** Kills the crew while a command of this role runs, and returns the attempt it left behind. */
async function leaveOrphan(t: TestContext, night: TestNight, realCommand: RealCommand, processes: number): Promise<AttemptTarget> {
  const crew = startCrew(t, night, { realCommand });
  await waitUntil(`the ${realCommand.role} runs`, () => night.world.calls(realCommand.role).length === 1, 30_000);
  const attemptId = night.world.calls(realCommand.role)[0]?.subject.split(" ")[1] ?? "";
  const target = { attemptId, worktree: join(night.folders.worktrees, attemptId) };
  t.after(() => stopProcesses(target));
  await waitUntil("its processes are found", () => scan(target).length >= processes, 30_000);
  await killHard(crew);
  assert.ok(scan(target).length >= processes, "the processes outlive the crew");
  return target;
}

async function assertStoppedFirst(t: TestContext, night: TestNight, target: AttemptTarget, attempts: number): Promise<void> {
  await runToTheEnd(t, night);
  assert.deepEqual(scan(target), []);
  const order = night.events().map(({ event }) => event);
  const stopped = order.indexOf("processes.stopped");
  assert.ok(stopped > 0 && stopped < order.indexOf("crew.resumed"), "stopped before any work went on");
  check.assertEnds(night, [{ issue: "AZ-1", state: "MERGED", park: null, attempts }]);
  check.assertOneOfEverything(night);
  check.assertLogIsWhole(night);
}

describe("processes that outlive a killed crew", { concurrency: 3 }, () => {
  for (const role of ["fixer", "verifier", "breaker", "reviewer"] as const) {
    test(`a ${role} command and its child in another session are stopped before the job goes on`, async (t) => {
      const night = oneJob(t);
      const target = await leaveOrphan(t, night, { role, mode: "child" }, 2);
      await assertStoppedFirst(t, night, target, role === "fixer" ? 2 : 1);
    });
  }

  test("a command that hides its environment and folder is stopped", async (t) => {
    const night = oneJob(t);
    const target = await leaveOrphan(t, night, { role: "fixer", mode: "hidden" }, 1);
    assert.ok(scan(target).some(({ pid }) => linuxProcTable.environment(pid).kind === "hidden"));
    await assertStoppedFirst(t, night, target, 2);
  });

  test("a command that ignores SIGTERM is killed", async (t) => {
    const night = oneJob(t);
    const target = await leaveOrphan(t, night, { role: "verifier", mode: "stubborn" }, 1);
    await assertStoppedFirst(t, night, target, 1);
  });

  test("a command is found when the crew died before it saved the pid", async (t) => {
    const night = oneJob(t);
    const target = await leaveOrphan(t, night, { role: "breaker", mode: "child" }, 2);
    night.withStore((store) => store.db.prepare("UPDATE commands SET pid = NULL, start_time = NULL, boot_id = NULL").run());
    await assertStoppedFirst(t, night, target, 1);
  });
});

test("a process that cannot be stopped parks its job, and no next attempt starts beside it", async (t) => {
  const night = new TestNight(tempFolder(t, "unstoppable"));
  night.world.create([
    { issue: issue(1), script: { ...GOOD, testsPass: [false, true] } },
    { issue: issue(2), script: GOOD },
  ]);
  night.adapters = fakeAdapters(night.world, { realCommand: { role: "verifier", mode: "quick" } });
  const real = linuxProcessLayer();
  const stuck = 2 ** 30;
  const signals: string[] = [];
  const firstAttempt = (): string => night.world.calls("verifier")[0]?.subject.split(" ")[1] ?? "none";
  const processes = {
    ...real,
    signal: (pid: number, signal: NodeJS.Signals) => {
      if (pid === stuck) signals.push(signal);
      else real.signal(pid, signal);
    },
    table: {
      ...real.table,
      pids: () => [...real.table.pids(), stuck],
      stat: (pid: number) => (pid === stuck ? { pid, parentPid: 1, state: "D", startTime: "1" } : real.table.stat(pid)),
      ownerUid: (pid: number) => (pid === stuck ? real.ownUid : real.table.ownerUid(pid)),
      environment: (pid: number) =>
        pid === stuck ? ({ kind: "text", value: `${ATTEMPT_ID_VARIABLE}=${firstAttempt()}` } as const) : real.table.environment(pid),
    },
  };
  const limits = { ...FAST_LIMITS, stop: { termGraceMs: 40, killGraceMs: 40, pollMs: 20 } };
  assert.equal(await night.run({ processes, limits }), "window_closed");
  check.assertEnds(night, [
    { issue: "AZ-1", state: "PARKED", park: "orphan_alive", attempts: 1 },
    { issue: "AZ-2", state: "MERGED", park: null, attempts: 1 },
  ]);
  assert.ok(signals.includes("SIGTERM") && signals.includes("SIGKILL"));
  const parked = night.events("job.state").find(({ data }) => data?.["state"] === "PARKED");
  assert.equal(parked?.critical, true);
  assert.match(String(parked?.data?.["note"]), new RegExp(String(stuck)));
});
