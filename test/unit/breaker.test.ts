import assert from "node:assert/strict";
import { test } from "node:test";
import { NotRunBehaviour } from "../../src/adapters/not-run-behaviour.js";
import { behaviourWords, pullRequestBody } from "../../src/domain/behaviour.js";
import { TestNight } from "../support/night.js";

const JOB = { issueKey: "AZ-1", rule: "python:S1481", file: "library/core.py", key: "AZ-1.key" };

test("only held is a behaviour proof; every other verdict is named in the pull request", () => {
  assert.doesNotMatch(pullRequestBody({ ...JOB, behaviour: "held" }), /No behaviour proof/);
  for (const [verdict, words] of [["not_run", "not run"], ["not_covered", "not covered"], [null, "not run"]] as const) {
    assert.match(pullRequestBody({ ...JOB, behaviour: verdict }), new RegExp(`\\*\\*No behaviour proof:\\*\\* the behaviour check returned ${words}\\.`));
  }
  assert.equal(behaviourWords("something new"), "not run", "an unknown verdict is never read as held");
});

test("a behaviour check that did not run never blocks a merge, and says not run in the report and the pull request", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  night.adapters = { ...night.adapters, behaviour: new NotRunBehaviour() };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  const [pr] = night.world.state.pullRequests;
  assert.match(pr?.body ?? "", /No behaviour proof:\*\* the behaviour check returned not run\./);
  const report = night.report();
  assert.match(report, /merged in pull request 1 at [^\n]*; behaviour check: not run/);
  assert.match(report, /Behaviour check: 0 held, 0 broken, 0 not covered, 1 not run\./);
  assert.doesNotMatch(report, /behaviour check: held/);
  night.withStore((store) => assert.equal(store.jobs.all()[0]?.behaviour, "not_run"));
});

test("a held behaviour check is a proof, and a broken one fails the attempt", async (t) => {
  const night = TestNight.with(t, { 1: { sameBehaviour: [false, true] } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [["MERGED", 2]]);
  assert.doesNotMatch(night.world.state.pullRequests[0]?.body ?? "", /No behaviour proof/);
  assert.match(night.report(), /Behaviour check: 1 held, 0 broken, 0 not covered, 0 not run\./);
});
