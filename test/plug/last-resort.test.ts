import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { findProcesses } from "../../src/process/find-processes.js";
import { linuxProcTable } from "../../src/process/proc-table.js";
import { GOOD } from "../fakes/world.js";
import * as check from "../harness/assertions.js";
import { runToTheEnd, startCrew } from "../harness/pull-the-plug.js";
import { tempFolder } from "../support/files.js";
import { issue, TestNight } from "../support/night.js";
import { waitUntil } from "../support/wait.js";

function oneJob(t: TestContext): TestNight {
  const night = new TestNight(tempFolder(t, "last-resort"));
  night.world.create([{ issue: issue(1), script: GOOD }]);
  return night;
}

test("an error that nothing catches leaves an incident and a report, and changes no job", async (t) => {
  const night = oneJob(t);
  const { code } = await startCrew(t, night, { throwAt: "state:ANALYSING" }).exited;
  assert.equal(code, 4);
  assert.equal(night.jobs()[0]?.state, "ANALYSING");
  const folder = join(night.folders.runs, night.events()[0]?.time.slice(0, 10) ?? "");
  assert.ok(readdirSync(folder).some((file) => file.startsWith("incident-")));
  const report = readFileSync(join(folder, `morning-report-${night.events()[0]?.run_id ?? ""}.md`), "utf8");
  assert.match(report, /The crew hit an unexpected error at \d\d:\d\d [A-Z]+: Error: nothing catches this/);
  assert.match(report, /## 7\. Tokens and value\n\n- Verdict: Not worth it yet: no fix merged\.\n- Fixer: 1000 tokens in 1 run\n/);

  await runToTheEnd(t, night);
  check.assertEnds(night, [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 1 }]);
  check.assertNothingRepeated(night);
  check.assertLogIsWhole(night);
});

test("a signal cancels a Fixer that does not end in time, and the attempt counts", async (t) => {
  const night = oneJob(t);
  const crew = startCrew(t, night, { realCommand: { role: "fixer", mode: "child" }, signalGraceMs: 200 });
  await waitUntil("the Fixer runs", () => night.world.calls("fixer").length === 1, 30_000);
  const attemptId = night.world.calls("fixer")[0]?.subject.split(" ")[1] ?? "";
  const target = { attemptId, worktree: join(night.folders.worktrees, attemptId) };
  const running = () => findProcesses(target, { table: linuxProcTable }).matches;
  await waitUntil("its processes are found", () => running().length >= 2, 30_000);
  crew.process.kill("SIGTERM");
  assert.equal((await crew.exited).code, 0);
  assert.deepEqual(running(), []);
  assert.equal(night.events("crew.stop").at(-1)?.result, "operator_stop");

  await runToTheEnd(t, night);
  check.assertEnds(night, [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
  check.assertFirstAttempt(night, "AZ-1", "killed");
});
