import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { Attempt } from "../../src/store/attempts.js";
import type { Finding } from "../../src/domain/findings.js";
import { readLines } from "../support/files.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

const FILE = "library/module_1.py";
const NEW_ISSUE = `python:S1481 at ${FILE}:1: Remove the unused local variable.`;
const oneFixerRun = { limits: { ...FAST_LIMITS, perNight: { ...FAST_LIMITS.perNight, fixerRuns: 1 } } };

const attemptsOf = (night: TestNight): (Attempt & { findings: Finding[] })[] =>
  night.withStore((store) =>
    store.jobs.all().flatMap(({ key }) => store.attempts.ofJob(key).map((attempt) => ({ ...attempt, findings: store.findings.ofAttempt(attempt.id) }))),
  );

const analyseResults = (night: TestNight): string[] =>
  night
    .events("step.done")
    .filter(({ data }) => data?.["step"] === "analyse")
    .map(({ result }) => result);

/** The branches whose new issues were read, in order. Each read names the branch and the file. */
const readBranches = (night: TestNight): string[] =>
  night.world.calls("new_issues").map(({ subject }) => {
    assert.ok(subject.endsWith(` ${FILE}`), subject);
    return subject.slice(0, -FILE.length - 1);
  });

test("analyse: a gate that is OK with a new issue of the job's rule in its file fails the attempt with that finding", async (t) => {
  const night = TestNight.with(t, { 1: { newIssues: [1] } });
  assert.equal(await night.run(oneFixerRun), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "PARKED", park: "fixer_runs_used", attempts: 1 }]);
  const [attempt] = attemptsOf(night);
  assert.equal(attempt?.status, "failed");
  assert.equal(attempt?.detail, `the fix leaves a new SonarQube issue in ${FILE}`);
  assert.deepEqual(attempt?.findings, [{ source: "sonarqube", text: NEW_ISSUE }]);
  assert.deepEqual(analyseResults(night), ["analyse: failed"]);
  assert.equal(readBranches(night).length, 1);
  assert.deepEqual(night.world.state.pullRequests, [], "no pull request for a fix that leaves a new issue");
});

test("analyse: a gate that is OK with no new issue in the file passes, after reading the attempt branch", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 1 }]);
  assert.deepEqual(analyseResults(night), ["analyse: passed"]);
  const [branch] = readBranches(night);
  assert.deepEqual(readBranches(night), [branch], "read once, for the one attempt");
  assert.equal(night.world.state.pullRequests[0]?.branch, branch, "the branch read is the attempt's own");
});

test("analyse: a new-issue read without an answer parks the job as gate_unavailable", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  let reads = 0;
  const newIssues = async (): Promise<never> => {
    reads += 1;
    throw new Error("503 Service Unavailable");
  };
  night.adapters = { ...night.adapters, gate: { ...night.adapters.gate, newIssues } };
  await night.run();
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "PARKED", park: "gate_unavailable", attempts: 1 }]);
  assert.equal(reads, FAST_LIMITS.adapterTries, "asked as often as any other read");
  assert.deepEqual(night.world.state.pullRequests, []);
});

test("candidate 1 leaves a new issue in its file and candidate 2 does not: candidate 2 merges, and only it gets a pull request", async (t) => {
  const night = TestNight.with(t, { 1: { newIssues: [1, 0] } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
  const [first, second] = attemptsOf(night);
  assert.deepEqual([first?.status, first?.detail], ["failed", `the fix leaves a new SonarQube issue in ${FILE}`]);
  assert.deepEqual(first?.findings, [{ source: "sonarqube", text: NEW_ISSUE }]);
  assert.deepEqual(second?.findings, []);
  assert.deepEqual(analyseResults(night), ["analyse: failed", "analyse: passed"]);

  const [firstBranch, secondBranch] = readBranches(night);
  assert.notEqual(firstBranch, secondBranch);
  const { pullRequests } = night.world.state;
  assert.deepEqual(pullRequests.map(({ branch, status }) => [branch, status]), [[secondBranch, "merged"]]);

  // Candidate 2 is told exactly what candidate 1 left behind.
  const briefs = readLines(join(night.world.folder, "briefs.jsonl")).map((line) => (JSON.parse(line) as { brief: string }).brief);
  assert.equal(briefs.length, 2);
  assert.match(briefs[1] ?? "", new RegExp(`Candidate 1 failed because the fix leaves a new SonarQube issue in ${FILE.replaceAll(".", "\\.")}`, "u"));
  assert.ok((briefs[1] ?? "").includes(NEW_ISSUE));
});
