import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { verifyLog } from "../../src/runlog/verify.js";
import { readLines } from "../support/files.js";
import { TestNight } from "../support/night.js";

test("a night without trouble merges the safe job and reports it", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 1 }]);
  assert.deepEqual(verifyLog(night.folders.runs).problems, []);

  const { pullRequests, branches } = night.world.state;
  assert.deepEqual(pullRequests.map(({ status, merges }) => [status, merges]), [["merged", 1]]);
  assert.deepEqual(Object.values(branches).map(({ pushes }) => pushes), [1]);
  const [first] = night.events();
  const report = readFileSync(join(night.folders.runs, first?.time.slice(0, 10) ?? "", `morning-report-${first?.run_id ?? ""}.md`), "utf8");
  assert.match(report, /merged in pull request 1/);
  assert.match(report, /Before: 1 open issues\n- After: 0 open issues/);
});

test("every message is acknowledged once its step is committed", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await night.run();
  night.withStore((store) => assert.deepEqual(store.deliveries.toAcknowledge(), []));
  const mailbox = JSON.parse(readFileSync(join(night.folders.state, "mailbox.json"), "utf8")) as { deliveries: { status: string }[] };
  const rounds = night.events("round.start").length;
  assert.ok(rounds >= 2, "the night goes on after its first round");
  assert.equal(mailbox.deliveries.length, 2 * rounds + 17, "a scout and a plan in each round, and 17 job steps");
  assert.ok(mailbox.deliveries.every(({ status }) => status === "acknowledged"));
});

const SOURCES = {
  tests: { testsPass: [false, true] },
  breaker: { sameBehaviour: [false, true] },
  sonarqube: { gate: ["ERROR", "OK"] },
  reviewer: { approved: [false, true] },
} as const;

for (const [source, script] of Object.entries(SOURCES)) {
  test(`attempt 2 receives the findings of attempt 1 from ${source}`, async (t) => {
    const night = TestNight.with(t, { 1: script });
    await night.run();
    assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
    const briefs = readLines(join(night.world.folder, "briefs.jsonl")).map((line) => (JSON.parse(line) as { brief: string }).brief);
    assert.equal(briefs.length, 2);
    assert.match(briefs[0] ?? "", /This is the first attempt/);
    assert.ok(briefs[1]?.includes(`"source": "${source}"`));
  });
}

test("the verify step logs the checks that ran, in order, with the time of each, and a failure keeps its note", async (t) => {
  const checks = ["ruff", "bandit", "api", "gitleaks", "pytest-3.10", "pytest-3.14"];
  const night = TestNight.with(t, { 1: { testsPass: [false, true], checks } });
  await night.run();
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
  const verified = night
    .events("step.done")
    .filter(({ data }) => data?.["step"] === "verify")
    .map(({ result, data }) => [result, data?.["note"], data?.["checks"], data?.["check_ms"]]);
  assert.deepEqual(verified, [
    ["verify: failed", "the pytest-3.14 check failed", checks.join(","), "10,20,30,40,50,60"],
    ["verify: passed", "the guards and the tests passed", checks.join(","), "10,20,30,40,50,60"],
  ]);
  const briefs = readLines(join(night.world.folder, "briefs.jsonl")).map((line) => (JSON.parse(line) as { brief: string }).brief);
  assert.ok(briefs[1]?.includes("pytest-3.14: tests: 1 failed"), "the failed check's name and output still reach attempt 2");
});

test("a Fixer that fails before it commits is a used attempt", async (t) => {
  const night = TestNight.with(t, { 1: { exitCodes: [1, 0] } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
});

test("every Fixer and Reviewer run is saved with its own token count, and a missing count stays missing", async (t) => {
  // Attempt 1 loses its connection twice, once without a count. Attempt 2 succeeds, and its review reports no count.
  // The Fixer's cost estimates follow the same runs; the second run reports none.
  const script = { exitCodes: [75, 0], fixerTokens: [100, null, 300], fixerUsd: [20, null, 50], reviewerTokens: [null] };
  const night = TestNight.with(t, { 1: script });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
  const rows = night.withStore((store) => store.db.prepare("SELECT role, round, tokens, usd_micros FROM token_use ORDER BY id").all());
  assert.deepEqual(
    rows.map((row) => [row["role"], row["round"], row["tokens"], row["usd_micros"]]),
    [["fixer", 1, 100, 20], ["fixer", 1, null, null], ["fixer", 1, 300, 50], ["reviewer", 1, null, null]],
  );
  const spent = (step: string): unknown[] =>
    night
      .events("step.done")
      // A step that was skipped because its attempt was over ran no model and says nothing about tokens.
      .filter(({ data }) => data?.["step"] === step && data["runs"] !== undefined)
      .map(({ data }) => [data?.["tokens"], data?.["runs"], data?.["runs_without_tokens"], data?.["file"], data?.["rule"]]);
  assert.deepEqual(spent("fix"), [
    [100, 2, 1, "library/module_1.py", "python:S1481"],
    [300, 1, 0, "library/module_1.py", "python:S1481"],
  ]);
  assert.deepEqual(spent("review"), [[0, 1, 1, "library/module_1.py", "python:S1481"]]);
  const [end] = night.events("round.end");
  assert.deepEqual([end?.data?.["tokens"], end?.data?.["runs"], end?.data?.["runs_without_tokens"]], [400, 4, 2]);
  const usd = (step: string): unknown[] =>
    night
      .events("step.done")
      .filter(({ data }) => data?.["step"] === step && data["runs"] !== undefined)
      .map(({ data }) => [data?.["usd_micros"], data?.["runs_without_usd"]]);
  assert.deepEqual(usd("fix"), [[20, 1], [50, 0]]);
  assert.deepEqual(usd("review"), [[0, 1]]);
  assert.deepEqual([end?.data?.["usd_micros"], end?.data?.["runs_without_usd"]], [70, 2]);
});

test("a job whose two candidates fail is parked, and the next job still runs", async (t) => {
  const night = TestNight.with(t, { 1: { gate: ["ERROR"] }, 2: {} });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [
    { issue: "AZ-1", state: "PARKED", park: "attempts_exhausted", attempts: 2 },
    { issue: "AZ-2", state: "MERGED", park: null, attempts: 1 },
  ]);
});
