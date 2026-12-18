import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { Attempt } from "../../src/store/attempts.js";
import { readLines } from "../support/files.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

const oneFixerRun = { limits: { ...FAST_LIMITS, perNight: { ...FAST_LIMITS.perNight, fixerRuns: 1 } } };

const attemptsOf = (night: TestNight): Attempt[] =>
  night.withStore((store) => store.jobs.all().flatMap(({ key }) => store.attempts.ofJob(key)));

const briefsOf = (night: TestNight): string[] =>
  readLines(join(night.world.folder, "briefs.jsonl")).map((line) => (JSON.parse(line) as { brief: string }).brief);

const stepData = (night: TestNight, step: string): Record<string, unknown>[] =>
  night
    .events("step.done")
    .filter(({ data }) => data?.["step"] === step)
    .map(({ data }) => data ?? {});

test("with the cap at one Fixer run, no second candidate starts", async (t) => {
  const night = TestNight.with(t, { 1: { testsPass: [false, true] } });
  assert.equal(await night.run(oneFixerRun), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "PARKED", park: "fixer_runs_used", attempts: 1 }]);
  assert.equal(night.world.calls("fixer").length, 1);
  const [parked] = night.events("job.state").filter(({ data }) => data?.["state"] === "PARKED");
  assert.match(String(parked?.data?.["note"]), /^candidate 1 failed because the .+ check failed; no Fixer run is left tonight$/u);
  assert.equal(parked?.critical, undefined, "a used limit is not critical");
});

test("candidate 2 starts from candidate 1's base in a new worktree, and is told what candidate 1 did and why it failed", async (t) => {
  const night = TestNight.with(t, { 1: { testsPass: [false, true] } });
  let moved = false;
  const hooks = {
    reached: async (point: string) => {
      if (point !== "state:FIXING" || moved) return;
      moved = true;
      // Main moves while candidate 1 runs. Candidate 2 must still answer the code candidate 1 answered.
      night.world.change(({ mainSha, commits }) => ({ mainSha: "a".repeat(40), commits: { ...commits, ["a".repeat(40)]: commits[mainSha] ?? {} } }));
    },
  };
  const base = night.world.state.mainSha;
  await night.run({ hooks });
  const [first, second] = attemptsOf(night);
  assert.equal(first?.baseSha, base);
  assert.equal(second?.baseSha, base, "the same base, not main's new head");
  assert.notEqual(second?.worktree, first?.worktree);
  // Main moved, so the branch that reaches the merge is also retested, in a worktree of its own.
  const candidateWorktrees = night.world.calls("worktree").filter(({ subject }) => !subject.includes("-retest-"));
  assert.equal(candidateWorktrees.length, 2, "each candidate has its own worktree");

  const briefs = briefsOf(night);
  assert.equal(briefs.length, 2);
  const [head = "", ...rest] = (briefs[1] ?? "").split("<untrusted-data>");
  const blocks = rest.map((part) => part.split("</untrusted-data>")[0] ?? "");
  const before = [head, ...rest.map((part) => part.split("</untrusted-data>")[1] ?? "")].join("");
  assert.match(before, /Candidate 1 failed because the .+ check failed\. Take a different approach: the smallest diff that clears the rule/u);
  const diff = blocks.find((block) => block.includes('"diff"')) ?? "";
  assert.match((JSON.parse(diff) as { diff: string }).diff, /fixed in attempt 1/u, "the diff of candidate 1 is inside a data block");
  assert.ok(!before.includes("fixed in attempt 1"));

  assert.deepEqual(stepData(night, "begin_attempt").map(({ candidate, candidates }) => [candidate, candidates]), [[1, 2], [2, 2]]);
  const [decided] = stepData(night, "decide");
  assert.match(String(decided?.["candidate_failed"]), /^the .+ check failed$/u);
  assert.match(String(decided?.["note"]), /candidate 2 of 2 starts from the same base/u);
});

test("when both candidates fail, the job parks and the Fixer ran exactly twice", async (t) => {
  const night = TestNight.with(t, { 1: { gate: ["ERROR"] } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "PARKED", park: "attempts_exhausted", attempts: 2 }]);
  assert.equal(night.world.calls("fixer").length, 2);
  assert.equal(stepData(night, "decide").length, 2);
});

test("a refusal by the Reviewer also starts candidate 2, which can merge", async (t) => {
  const night = TestNight.with(t, { 1: { approved: [false, true] } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
  assert.match(briefsOf(night)[1] ?? "", /Candidate 1 failed because the Reviewer refused the candidate/u);
  assert.equal(night.world.calls("fixer").length, 2);
});
