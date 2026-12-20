import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { COVERED_NOTE, jobKey } from "../../src/domain/job-key.js";
import type { CrewHooks } from "../../src/omega/services.js";
import { verifyLog } from "../../src/runlog/verify.js";
import { sha256 } from "../../src/util/hash.js";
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

/** A file whose changes are pr-only, so its job opens a pull request and ends held for a person. */
const PR_ONLY_FILE = "library/settings_1.txt";

/** A night that holds AZ-1's pull request for a person, after which another merge changes the issue's file. */
async function heldThenFileChanged(night: TestNight): Promise<string> {
  assert.equal(await night.run(), "window_closed");
  const sha = night.world.commitOnMain((files) => ({ ...files, [PR_ONLY_FILE]: `${files[PR_ONLY_FILE] ?? ""}# another merge\n` }));
  return night.world.files(sha)[PR_ONLY_FILE] ?? "";
}

const jobsOfIssue = (night: TestNight) =>
  night.withStore((store) => store.jobs.ofIssue("AZ-1").map(({ key, state, planNote, prNumber }) => ({ key, state, planNote, prNumber })));

const supersededLine = (night: TestNight, key: string) =>
  night.events("job.state").find(({ job_id, data }) => job_id === key && data?.["state"] === "SUPERSEDED");

test("of two planned jobs for one issue, the later one is superseded before any push while the first one's pull request is open", async (t) => {
  const night = TestNight.with(t, { 1: { file: PR_ONLY_FILE } });
  const content = await heldThenFileChanged(night);
  // A second job for the issue, found before the scout knew to set it apart, as rehearsal 4's was.
  const [held] = jobsOfIssue(night);
  const facts = night.withStore((store) => store.jobs.require(held?.key ?? ""));
  const later = { ...facts, fileHash: sha256(content) };
  const key = jobKey(later);
  night.withStore((store) => store.transaction(() => store.jobs.insert(key, later, "scout", new Date().toISOString())));

  assert.equal(await night.run(), "window_closed");
  const states = Object.fromEntries(jobsOfIssue(night).map((job) => [job.key, job.state]));
  assert.deepEqual(states, { [held?.key ?? ""]: "HELD_FOR_PERSON", [key]: "SUPERSEDED" });
  const line = supersededLine(night, key);
  assert.deepEqual([line?.data?.["from"], line?.data?.["note"]], ["ANALYSING", COVERED_NOTE]);
  const branches = Object.keys(night.world.state.branches);
  assert.ok(!branches.some((branch) => branch.includes(key)), "nothing of the later job was pushed");
  assert.equal(night.world.state.pullRequests.length, 1, "and no pull request was opened");
  assert.deepEqual(night.world.calls("delete_branch"), [], "no branch was on the fork to delete");
  const step = night.events("step.done").find(({ job_id, data }) => job_id === key && data?.["step"] === "push");
  assert.deepEqual([step?.result, step?.data?.["note"]], ["push: superseded", COVERED_NOTE]);
  assert.deepEqual(night.events("invariant.broken"), []);
});

test("a job whose issue gets an open pull request after its push is superseded before its own opens, and its branch is deleted", async (t) => {
  const night = TestNight.with(t, { 1: { file: PR_ONLY_FILE } });
  await heldThenFileChanged(night);
  // Closed without a merge, so a new job starts; the pull request opens again before the new job opens its own.
  const setStatus = (status: "open" | "closed"): void =>
    night.world.change(({ pullRequests }) => ({ pullRequests: pullRequests.map((item) => (item.number === 1 ? { ...item, status } : item)) }));
  setStatus("closed");
  const hooks: CrewHooks = {
    reached: async (point) => {
      if (point === "state:GATE_OK") setStatus("open");
    },
  };

  assert.equal(await night.run({ hooks }), "window_closed");
  const later = jobsOfIssue(night).find(({ state }) => state !== "HELD_FOR_PERSON");
  assert.equal(later?.state, "SUPERSEDED");
  assert.equal(supersededLine(night, later?.key ?? "")?.data?.["from"], "GATE_OK");
  const deleted = night.world.calls("delete_branch").map(({ subject }) => subject);
  assert.deepEqual(deleted, [`nightcrew/${later?.key ?? ""}/attempt-1`]);
  assert.deepEqual(Object.keys(night.world.state.branches).filter((branch) => branch.includes(later?.key ?? "")), []);
  assert.deepEqual(night.world.state.pullRequests.map(({ number }) => number), [1]);
});

test("a job whose two candidates fail is parked, and the next job still runs", async (t) => {
  const night = TestNight.with(t, { 1: { gate: ["ERROR"] }, 2: {} });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [
    { issue: "AZ-1", state: "PARKED", park: "attempts_exhausted", attempts: 2 },
    { issue: "AZ-2", state: "MERGED", park: null, attempts: 1 },
  ]);
});
