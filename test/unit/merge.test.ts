import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import type { CodeHost, CrewAdapters, GateTarget } from "../../src/adapters/types.js";
import type { GateReading } from "../../src/domain/gate.js";
import { branchName } from "../../src/domain/job-key.js";
import { refuseMerge, type MergeFacts } from "../../src/domain/merge-check.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { PASSING_CHECKS, type FakeCheckRun } from "../fakes/world.js";
import { assertParked, candidateOf, crash } from "../support/crash.js";
import { TestNight } from "../support/night.js";

const OTHER = "f".repeat(40);

function changeCodeHost(night: TestNight, change: (real: CodeHost) => Partial<CodeHost>): void {
  const real = night.adapters.codeHost;
  const codeHost = Object.assign(Object.create(real) as CodeHost, change(real));
  night.adapters = { ...night.adapters, codeHost };
}

function changeGate(night: TestNight, read: CrewAdapters["gate"]["read"]): void {
  night.adapters = { ...night.adapters, gate: { ...night.adapters.gate, read } };
}

const moveHead = (night: TestNight): void =>
  night.world.change(({ pullRequests }) => ({ pullRequests: pullRequests.map((item) => ({ ...item, headSha: OTHER })) }));

/** Somebody else's change lands on main, in a file the job does not touch. */
const moveMain = (night: TestNight): string => night.world.commitOnMain((files) => ({ ...files, "elsewhere.py": `# moved ${Object.keys(files).length}\n` }));

const stepsDone = (night: TestNight): string[] => night.events("step.done").map(({ result }) => result);

const dataOf = (night: TestNight, step: string): LogLine["data"][] =>
  night.events("step.done").filter(({ data }) => data?.["step"] === step).map(({ data }) => data);

const parkNote = (night: TestNight): unknown => night.events("job.state").findLast(({ data }) => data?.["state"] === "PARKED")?.data?.["note"];

const subjects = (night: TestNight, call: string): string[] => night.world.calls(call).map(({ subject }) => subject);

const NO_FORCE = /force|rebase/iu;

function afterOpening(night: TestNight, change: (night: TestNight) => void): void {
  changeCodeHost(night, (real) => ({
    openPullRequest: async (request) => {
      const opened = await real.openPullRequest(request);
      change(night);
      return opened;
    },
  }));
}

function assertNothingMerged(night: TestNight): void {
  const { pullRequests } = night.world.state;
  assert.deepEqual(pullRequests.map(({ status, merges }) => [status, merges]), [["open", 0]]);
}

test("no merge when the pull request head is not the verified commit", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  afterOpening(night, moveHead);
  await night.run();
  assertNothingMerged(night);
  assertParked(night, "head_changed", false);
});

test("a stale branch is updated from the tested head, retested in a fresh worktree, and merged only at the new tested head", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  let movedMain = "";
  afterOpening(night, () => {
    movedMain = moveMain(night);
  });
  const runs: { worktree: string; baseSha: string }[] = [];
  const { tests } = night.adapters;
  night.adapters = {
    ...night.adapters,
    tests: {
      run: async (context, change) => {
        runs.push({ worktree: context.worktree, baseSha: change.baseSha });
        return tests.run(context, change);
      },
    },
  };
  const { read } = night.adapters.gate;
  const gateShas: string[] = [];
  changeGate(night, async (target) => {
    gateShas.push(target.sha);
    return read(target);
  });
  await night.run();

  assert.equal(night.jobs()[0]?.state, "MERGED");
  const tested = candidateOf(night);
  const [candidate = "", main] = night.world.parentsOf(tested);
  assert.equal(main, movedMain, "GitHub merged main into the tested head");
  assert.deepEqual(subjects(night, "update_branch"), [`1 ${candidate}`], "updated once, only from the tested head");
  assert.deepEqual(subjects(night, "merge"), [`1 ${tested}`], "merged only at the retested head");
  assert.equal(night.world.state.pullRequests[0]?.headSha, tested);
  assert.ok(gateShas.includes(tested), "the gate was read for the new head");
  const retest = runs.at(-1);
  assert.match(retest?.worktree ?? "", /-retest-\d+$/u, "the new head is tested in a worktree of its own");
  assert.equal(retest?.baseSha, movedMain);
  assert.equal(existsSync(retest?.worktree ?? ""), false, "the retest worktree is removed");
  assert.deepEqual(dataOf(night, "merge").map((data) => [data?.["tested_sha"], data?.["merged_sha"], data?.["updated"]]), [
    [tested, night.world.state.mainSha, true],
  ]);
  assert.equal(night.world.state.branches[branchName(night.withStore((store) => store.jobs.all()[0]?.key ?? ""), 1)]?.pushes, 1);
  assert.deepEqual(night.world.calls().filter(({ name }) => NO_FORCE.test(name)), [], "no force push and no rebase");
});

test("a branch based on the head of main is merged without an update", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await night.run();
  assert.equal(night.jobs()[0]?.state, "MERGED");
  assert.deepEqual(subjects(night, "update_branch"), []);
  assert.deepEqual(dataOf(night, "update").map((data) => data?.["update"]), [false]);
  assert.ok(stepsDone(night).includes("retest: skipped"));
  assert.deepEqual(dataOf(night, "merge").map((data) => data?.["updated"]), [false]);
});

test("with up-to-date branches required, a merge refused because main moved merges nothing and goes back to the update", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  night.world.change(() => ({ requireUpToDate: true }));
  let moved = false;
  changeCodeHost(night, (real) => ({
    merge: async (request) => {
      if (!moved) {
        moved = true;
        moveMain(night);
      }
      await real.merge(request);
    },
  }));
  await night.run();
  assert.equal(night.jobs()[0]?.state, "MERGED");
  const tested = candidateOf(night);
  const [candidate] = night.world.parentsOf(tested);
  assert.deepEqual(subjects(night, "merge"), [`1 ${candidate}`, `1 ${tested}`]);
  assert.deepEqual(subjects(night, "update_branch"), [`1 ${candidate}`]);
  assert.equal(night.world.state.pullRequests[0]?.merges, 1);
  const steps = stepsDone(night);
  assert.deepEqual(steps.slice(steps.indexOf("merge: skipped"), steps.indexOf("merge: skipped") + 5), [
    "merge: skipped",
    "update: passed",
    "retest: passed",
    "merge_check: passed",
    "merge: passed",
  ]);
});

test("a branch that conflicts with main is parked and never merged", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  let opened = false;
  afterOpening(night, () => {
    if (opened) return;
    opened = true;
    night.world.commitOnMain((files) => Object.fromEntries(Object.keys(files).map((file) => [file, "# rewritten on main\n"])));
  });
  await night.run();
  // Main rewrote the file, so a later round may plan a new job for it. The first pull request is never merged.
  const [first] = night.world.state.pullRequests;
  assert.deepEqual([first?.status, first?.merges], ["open", 0]);
  const parked = night.events("job.state").find(({ data }) => data?.["state"] === "PARKED");
  assert.deepEqual([parked?.data?.["park"], parked?.data?.["pr"], parked?.critical], ["conflict", 1, true]);
});

test("a retest that fails parks the job and merges nothing", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  afterOpening(night, moveMain);
  const { tests } = night.adapters;
  night.adapters = {
    ...night.adapters,
    tests: {
      run: async (context, change) => {
        const result = await tests.run(context, change);
        return context.worktree.includes("-retest-") ? { ...result, passed: false, check: "pytest-3.14", output: "1 failed" } : result;
      },
    },
  };
  await night.run();
  assertNothingMerged(night);
  assertParked(night, "retest_failed", false);
  assert.match(String(parkNote(night)), /the pytest-3\.14 check failed on the updated head/u);
});

const run = (name: string, status: string, conclusion: string | null): FakeCheckRun => ({ name, status, conclusion });

/** The SonarCloud app's own check, as on main's head. */
const sonarCloud = (status: string, conclusion: string | null): FakeCheckRun => ({ ...run("SonarCloud Code Analysis", status, conclusion), app: "sonarqubecloud" });

/** The fork's GitHub Actions job "SonarQube". `startsMs` is from when its commit became the pull request head. */
const sonarQube = (status: string, conclusion: string | null, startsMs: number): FakeCheckRun => ({ ...run("SonarQube", status, conclusion), startsMs });

const SONARQUBE_ON_MAIN = [[run("SonarQube", "completed", "success")]];

/** The places in the world's log of each read of a commit's check runs, and of the merge. */
function readsAndMerge(night: TestNight, sha: string): { reads: number[]; merge: number } {
  const calls = night.world.calls();
  const reads = calls.flatMap(({ name, subject }, index) => (name === "check_runs" && subject === sha ? [index] : []));
  return { reads, merge: calls.findIndex(({ name }) => name === "merge") };
}

function withChecks(night: TestNight, checks: Readonly<Record<string, readonly (readonly FakeCheckRun[])[]>>): void {
  night.world.change(() => ({ checks }));
}

test("the checks waited for are the names on main's head, read from GitHub", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  withChecks(night, {
    main: [[run("only on main", "in_progress", null)]],
    head: [[run("only on main", "completed", "success")]],
  });
  await night.run();
  assert.equal(night.jobs()[0]?.state, "MERGED");
  assert.deepEqual(dataOf(night, "merge_check").map((data) => data?.["checks"]), ["github-actions/only on main"]);
  assert.ok(subjects(night, "check_runs").includes(night.world.parentsOf(night.world.state.mainSha)[0] ?? ""), "main's head was read");
});

test("a check that has not started yet is waited for", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  withChecks(night, {
    head: [
      [run("tests", "completed", "success")],
      [run("tests", "completed", "success"), sonarCloud("queued", null)],
      [run("tests", "completed", "success"), sonarCloud("completed", "neutral")],
    ],
  });
  await night.run();
  assert.equal(night.jobs()[0]?.state, "MERGED");
  const tested = candidateOf(night);
  assert.equal(subjects(night, "check_runs").filter((sha) => sha === tested).length, 4, "read until every check finished, and once more after the settle");
  const [data] = dataOf(night, "merge_check");
  assert.equal(data?.["checks"], "github-actions/tests,sonarqubecloud/SonarCloud Code Analysis");
  assert.ok(Number(data?.["checks_wait_ms"]) > 0, "the wait is recorded");
  assert.equal(typeof data?.["gate_wait_ms"], "number");
});

const CHECK_PARKS: readonly [string, Readonly<Record<string, readonly (readonly FakeCheckRun[])[]>>, RegExp][] = [
  ["a failed check", { head: [[run("tests", "completed", "success"), sonarCloud("completed", "failure")]] }, /"SonarCloud Code Analysis" ended failure/u],
  ["an expected check that never appears", { head: [[run("tests", "completed", "success")]] }, /"SonarCloud Code Analysis" never appeared/u],
  ["a check that never finishes", { head: [[run("tests", "completed", "success"), sonarCloud("in_progress", null)]] }, /"SonarCloud Code Analysis" did not finish/u],
  ["a cancelled check main's head does not have", { head: [[...PASSING_CHECKS, run("extra", "completed", "cancelled")]] }, /"extra" ended cancelled/u],
  ["a timed-out check", { head: [[run("tests", "completed", "timed_out"), sonarCloud("completed", "success")]] }, /"tests" ended timed_out/u],
  ["no check runs on main's head", { main: [[]] }, /main's head has no check runs/u],
  [
    "a run named as main's check but made by another app",
    { main: SONARQUBE_ON_MAIN, head: [[{ ...run("SonarQube", "completed", "success"), app: "another-app" }]] },
    /"SonarQube" never appeared on the tested head/u,
  ],
  [
    "an expected check with no run started after the pull request opened, by the deadline",
    { main: SONARQUBE_ON_MAIN, head: [[sonarQube("completed", "success", -20_000)]] },
    /the check "SonarQube" has no run started after the pull request opened/u,
  ],
];

for (const [name, checks, note] of CHECK_PARKS) {
  test(`no merge after ${name}, and the check is named`, async (t) => {
    const night = TestNight.with(t, { 1: {} });
    withChecks(night, checks);
    await night.run();
    assertNothingMerged(night);
    assertParked(night, "checks_not_ok", false);
    assert.match(String(parkNote(night)), note);
  });
}

test("the push run of SonarQube finished before the pull request opened; the pull_request run that starts 5 s later is waited for", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  withChecks(night, {
    main: SONARQUBE_ON_MAIN,
    head: [
      // When merge_check starts, GitHub has not created the pull_request run yet.
      [sonarQube("completed", "success", -20_000)],
      [sonarQube("completed", "success", -20_000), sonarQube("queued", null, 5_000)],
      [sonarQube("completed", "success", -20_000), sonarQube("completed", "success", 5_000)],
    ],
  });
  await night.run();
  assert.equal(night.jobs()[0]?.state, "MERGED");
  const { reads, merge } = readsAndMerge(night, candidateOf(night));
  assert.equal(reads.length, 4, "read until the pull_request run completed, and once more after the settle");
  assert.ok(merge > (reads[2] ?? Infinity), "merged only after the read that showed the pull_request run completed");
  const [data] = dataOf(night, "merge_check");
  assert.equal(data?.["checks"], "github-actions/SonarQube");
  assert.equal(data?.["checks_since"], night.world.state.pullRequests[0]?.createdAt);
});

test("after an update, the push run finishes first and the pull_request run appears during the settle; no merge before it completes", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  afterOpening(night, moveMain);
  withChecks(night, {
    main: SONARQUBE_ON_MAIN,
    head: [
      // The push run of the updated head is done, and the list passes: the crew settles.
      [sonarQube("completed", "success", 1_000)],
      // GitHub created the pull_request run during the settle.
      [sonarQube("completed", "success", 1_000), sonarQube("in_progress", null, 8_000)],
      [sonarQube("completed", "success", 1_000), sonarQube("completed", "success", 8_000)],
    ],
  });
  await night.run();
  assert.equal(night.jobs()[0]?.state, "MERGED");
  const tested = candidateOf(night);
  assert.deepEqual(subjects(night, "update_branch").length, 1, "the branch was updated");
  const { reads, merge } = readsAndMerge(night, tested);
  assert.equal(reads.length, 4, "settled, saw the new run, waited for it, and settled again");
  assert.ok(merge > (reads[2] ?? Infinity), "merged only after the read that showed the pull_request run completed");
  assert.deepEqual(dataOf(night, "merge").map((data) => data?.["tested_sha"]), [tested]);
});

test("after an update, a completed run that started before GitHub made the updated head does not count", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  afterOpening(night, moveMain);
  withChecks(night, { main: SONARQUBE_ON_MAIN, head: [[sonarQube("completed", "success", -3_000)]] });
  await night.run();
  assertNothingMerged(night);
  assertParked(night, "checks_not_ok", false);
  assert.match(String(parkNote(night)), /the check "SonarQube" has no run started after the branch was updated/u);
  const tested = candidateOf(night);
  const updatedAt = night.world.state.commitTimes?.[tested];
  assert.ok(updatedAt !== undefined, "GitHub made the updated head");
  assert.equal(night.withStore((store) => store.jobs.all()[0]?.checksSince), updatedAt, "the committer date is saved on the job");
  assert.deepEqual(dataOf(night, "merge_check").map((data) => data?.["checks_since"]), [updatedAt]);
});

test("jobs merge one at a time, and the next job is based on the main the merge before it made", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  await night.run();
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "MERGED"]);
  const [first, second] = [...night.world.state.pullRequests].sort((a, b) => a.number - b.number);
  const secondBase = night.withStore((store) => {
    const job = store.jobs.all().find(({ prNumber }) => prNumber === second?.number);
    return job === undefined ? undefined : store.attempts.ofJob(job.key)[0]?.baseSha;
  });
  assert.ok(first?.mergeSha !== undefined);
  assert.equal(secondBase, first.mergeSha, "the second job started from the main the first merge made");
  assert.deepEqual(subjects(night, "update_branch"), []);
});

const GATES: readonly [string, (sha: string) => GateReading | undefined, string][] = [
  ["is ERROR", (sha) => ({ sha, status: "ERROR", complete: true, problems: [] }), "gate_not_ok"],
  ["is almost OK", (sha) => ({ sha, status: "ok", complete: true, problems: [] }), "gate_not_ok"],
  ["is missing", () => undefined, "gate_unavailable"],
  ["is still being computed", (sha) => ({ sha, status: "OK", complete: false, problems: [] }), "gate_unavailable"],
  ["belongs to another commit", () => ({ sha: OTHER, status: "OK", complete: true, problems: [] }), "gate_unavailable"],
];

for (const [name, reading, reason] of GATES) {
  test(`no merge when the gate on the pull request head ${name}`, async (t) => {
    const night = TestNight.with(t, { 1: {} });
    const { read } = night.adapters.gate;
    changeGate(night, async (target) => (night.world.state.pullRequests.length > 0 ? reading(target.sha) : read(target)));
    await night.run();
    assertNothingMerged(night);
    assertParked(night, reason, false);
  });
}

test("the merge check reads the analysis of the attempt branch, never main's; after the merge, main's merge commit is read", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { read } = night.adapters.gate;
  const targets: GateTarget[] = [];
  const afterMerge: GateTarget[] = [];
  changeGate(night, async (target) => {
    const { pullRequests } = night.world.state;
    if (pullRequests.some(({ status }) => status === "open")) targets.push(target);
    else if (pullRequests.some(({ status }) => status === "merged")) afterMerge.push(target);
    return read(target);
  });
  await night.run();
  const key = night.withStore((store) => store.jobs.all()[0]?.key ?? "");
  assert.ok(targets.length > 0);
  assert.deepEqual(new Set(targets.map(({ branch }) => branch)), new Set([branchName(key, 1)]));
  assert.deepEqual(afterMerge, [{ sha: night.world.state.mainSha }], "once, main's merge commit, without a branch");
});

test("no merge when the adapter refuses because the head changed after the check", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  changeCodeHost(night, (real) => ({
    merge: async (request) => {
      moveHead(night);
      await real.merge(request);
    },
  }));
  await night.run();
  assertNothingMerged(night);
  assertParked(night, "head_changed", false);
  const steps = stepsDone(night);
  const back = steps.slice(steps.indexOf("merge: skipped"), steps.indexOf("merge: skipped") + 4);
  assert.deepEqual(back, ["merge: skipped", "update: passed", "retest: skipped", "merge_check: parked"], "back to the update, never merged");
});

test("an open merge intent is checked again after a restart; when main moved, the old head is never merged, and the branch is updated and retested", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:merge");
  const old = candidateOf(night);
  moveMain(night);
  assert.equal(await night.run(), "window_closed");
  assert.equal(night.jobs()[0]?.state, "MERGED");
  const tested = candidateOf(night);
  assert.deepEqual(night.world.parentsOf(tested)[0], old);
  assert.deepEqual(subjects(night, "merge"), [`1 ${tested}`], "the old head was never merged");
  assert.deepEqual(subjects(night, "update_branch"), [`1 ${old}`]);
});

test("a merge call that fails after it merged is not repeated", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  changeCodeHost(night, (real) => ({
    merge: async (request) => {
      await real.merge(request);
      throw new Error("the connection was lost");
    },
  }));
  await night.run();
  assert.equal(night.jobs()[0]?.state, "MERGED");
  assert.equal(night.world.state.pullRequests[0]?.merges, 1);
});

test("all facts must hold, and the first that does not names the reason", () => {
  const facts: MergeFacts = {
    verifiedSha: "a",
    verifiedMainSha: "m",
    headSha: "a",
    mainSha: "m",
    gate: { sha: "a", status: "OK", complete: true, problems: [] },
  };
  assert.equal(refuseMerge(facts), undefined);
  assert.equal(refuseMerge({ ...facts, headSha: "b", mainSha: "n" })?.reason, "head_changed");
  assert.equal(refuseMerge({ ...facts, gate: undefined, mainSha: "n" })?.reason, "gate_unavailable");
  assert.equal(refuseMerge({ ...facts, mainSha: "n" })?.reason, "main_moved");
});
