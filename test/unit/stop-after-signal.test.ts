import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { STOP_EXIT_CODES } from "../../src/domain/stop-reasons.js";
import { StopControl } from "../../src/process/stop-control.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";
import { waitUntil } from "../support/wait.js";

const GIT_DIED = "git worktree add ended with exit code 1: fatal: interrupted";

/** The first worktree fails as a git that died would. With a stop, the same Ctrl+C reaches the crew first. */
function failFirstWorktree(night: TestNight, stop: StopControl | undefined): void {
  const { worktrees } = night.adapters;
  let calls = 0;
  const create: typeof worktrees.create = async (worktree, baseSha) => {
    calls += 1;
    if (calls > 1) return worktrees.create(worktree, baseSha);
    if (stop !== undefined) {
      process.kill(process.pid, "SIGINT");
      await waitUntil("the signal starts the drain", () => stop.drain.aborted);
    }
    throw new Error(GIT_DIED);
  };
  night.adapters = { ...night.adapters, worktrees: Object.assign(Object.create(worktrees) as typeof worktrees, { create }) };
}

const incidentFiles = (night: TestNight): string[] =>
  readdirSync(night.folders.runs, { recursive: true, encoding: "utf8" }).filter((path) => /incident-[^/]*\.json$/u.test(path));

test("a child that dies after SIGINT is part of the stop: operator_stop, exit 0, the normal report and no incident", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const stop = new StopControl();
  failFirstWorktree(night, stop);
  // The grace time never runs out, so the step is never cancelled: only the error ends it.
  assert.equal(await night.run({ stop, limits: { ...FAST_LIMITS, signalGraceMs: 60_000 } }), "operator_stop");

  assert.equal(stop.cancel.aborted, false, "the step was not cut short by the grace time");
  assert.deepEqual(night.events("stop.asked").map(({ result }) => result), ["SIGINT"]);
  const [after] = night.events("stop.error_after_stop");
  assert.match(String(after?.data?.["note"]), /^git worktree add ended with exit code 1/u);
  assert.deepEqual(night.events("crew.stop").map(({ result, data }) => [result, data?.["exit"]]), [["operator_stop", 0]]);
  assert.deepEqual(night.events("crew.incident"), []);
  assert.deepEqual(incidentFiles(night), []);
  assert.match(night.report(), /Last stop: operator\\_stop at /u);
});

test("the same error before any stop request still goes through the last-resort path", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  failFirstWorktree(night, undefined);
  assert.equal(await night.run({ limits: { ...FAST_LIMITS, signalGraceMs: 60_000 } }), "fatal");

  assert.deepEqual(night.events("stop.error_after_stop"), []);
  assert.deepEqual(night.events("crew.stop").map(({ result, data }) => [result, data?.["exit"]]), [["fatal", STOP_EXIT_CODES.fatal]]);
  assert.equal(night.events("crew.incident").length, 1);
  assert.equal(incidentFiles(night).length, 1);
});
