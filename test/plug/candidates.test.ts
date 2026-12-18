import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { LogLine } from "../../src/runlog/chain.js";
import { GOOD } from "../fakes/world.js";
import * as check from "../harness/assertions.js";
import type { KillPoint, PlugSignal } from "../harness/kill-points.js";
import { pullPlugAt, runToTheEnd } from "../harness/pull-the-plug.js";
import { tempFolder } from "../support/files.js";
import { issue, TestNight } from "../support/night.js";

/** The decide that sends the job to candidate 2 is saved: candidate 1 is finished, candidate 2 has not begun. */
const AFTER_DECIDE: KillPoint = {
  name: "step:decide",
  matches: ({ event, data }: LogLine) => event === "step.done" && data?.["step"] === "decide" && data["candidate_failed"] !== undefined,
  resumesAt: { SIGKILL: "begin_attempt", SIGHUP: "begin_attempt" },
};

/** Candidate 2 has begun: the job is FIXING again, before its Fixer runs. */
const CANDIDATE_2_BEGUN: KillPoint = {
  name: "step:begin_attempt",
  matches: ({ event, data }: LogLine) => event === "step.done" && data?.["step"] === "begin_attempt" && data["candidate"] === 2,
  resumesAt: { SIGKILL: "fix", SIGHUP: "fix" },
};

/** The Reviewer refuses candidate 1 after it was pushed and analysed, and approves candidate 2. */
function candidatesNight(t: TestContext): TestNight {
  const night = new TestNight(tempFolder(t, "plug"));
  night.world.create([{ issue: issue(1), script: { ...GOOD, approved: [false, true] } }]);
  return night;
}

const subjects = (night: TestNight, call: string): string[] => night.world.calls(call).map(({ subject }) => subject);

const attemptStatuses = (night: TestNight): string[] =>
  night.withStore((store) => store.jobs.all().flatMap((job) => store.attempts.ofJob(job.key).map(({ status }) => status)));

function assertCandidate1Once(night: TestNight): void {
  const fixer = subjects(night, "fixer");
  const [first] = fixer;
  assert.equal(fixer.filter((subject) => subject === first).length, 1, "candidate 1's Fixer ran once");
  // Candidate 1 was pushed and reviewed before it was refused: each happened once.
  assert.ok(Object.keys(night.world.state.branches).length >= 1, "candidate 1 was pushed");
  check.assertOneOfEverything(night);
  check.assertNothingRepeated(night);
  check.assertLogIsWhole(night);
  check.assertRestarts(night, 1);
}

for (const signal of ["SIGKILL", "SIGHUP"] as const satisfies readonly PlugSignal[]) {
  describe(`the crew killed with ${signal} between the two candidates`, { concurrency: 2 }, () => {
    test("after the decide for candidate 2: candidate 1 is not redone, and candidate 2 runs once and merges", async (t) => {
      const night = candidatesNight(t);
      await pullPlugAt(t, night, AFTER_DECIDE, signal);
      assert.equal(subjects(night, "fixer").length, 1, "killed before candidate 2's Fixer");
      await runToTheEnd(t, night);
      assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [["MERGED", 2]]);
      assert.equal(new Set(subjects(night, "fixer")).size, 2, "one Fixer run per candidate");
      assert.equal(subjects(night, "fixer").length, 2);
      assert.deepEqual(attemptStatuses(night), ["failed", "running"]);
      assertCandidate1Once(night);
      check.assertResumedAt(night, AFTER_DECIDE.resumesAt[signal]);
    });

    test("after candidate 2 began: candidate 1 is not redone, and the interrupted candidate 2 counts as used", async (t) => {
      const night = candidatesNight(t);
      await pullPlugAt(t, night, CANDIDATE_2_BEGUN, signal, { pauseOn: 2 });
      await runToTheEnd(t, night);
      // An interrupted Fixer attempt always counts as used, so a hung Fixer cannot run without limit.
      assert.deepEqual(night.jobs().map(({ state, park, attempts }) => [state, park, attempts]), [["PARKED", "attempts_exhausted", 2]]);
      assert.equal(subjects(night, "fixer").length, 1, "candidate 1 ran once, and no third candidate started");
      assert.deepEqual(attemptStatuses(night), ["failed", "killed"]);
      assertCandidate1Once(night);
      check.assertResumedAt(night, CANDIDATE_2_BEGUN.resumesAt[signal]);
    });
  });
}
