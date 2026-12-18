import assert from "node:assert/strict";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CredentialError } from "../../src/adapters/ask.js";
import type { Builder, CodeHost } from "../../src/adapters/types.js";
import { StopControl } from "../../src/process/stop-control.js";
import { branchName } from "../../src/domain/job-key.js";
import { judgeBranch, judgeFoundPullRequest, judgeMerged, judgeUpdated } from "../../src/omega/side-effects.js";
import { REVIEWER_MODEL } from "../fakes/adapters.js";
import { gateKey } from "../fakes/world.js";
import { assertNothingRepeated, assertOneOfEverything } from "../harness/assertions.js";
import { assertParked, candidateOf, crash } from "../support/crash.js";
import { TestNight } from "../support/night.js";
import { waitUntil } from "../support/wait.js";

const OTHER = "f".repeat(40);
const MERGED = ["MERGED", null];

const OPENED = "2026-12-18T10:00:00Z";

const firstEnd = (night: TestNight): unknown[] => [night.jobs()[0]?.state, night.jobs()[0]?.park];

test("a push intent is judged by the remote branch", () => {
  assert.deepEqual(judgeBranch("a", "a"), { kind: "done", result: "a" });
  assert.deepEqual(judgeBranch(undefined, "a"), { kind: "not_done" });
  const other = judgeBranch("b", "a");
  assert.equal(other.kind === "refused" && other.reason, "conflict");
});

test("a pull request intent adopts what exists, but not a closed one", () => {
  assert.deepEqual(judgeFoundPullRequest(undefined), { kind: "not_done" });
  assert.deepEqual(judgeFoundPullRequest({ number: 7, status: "open", headSha: "a", createdAt: OPENED }), { kind: "done", result: "7" });
  const closed = judgeFoundPullRequest({ number: 7, status: "closed", headSha: "a", createdAt: OPENED });
  assert.equal(closed.kind === "refused" && closed.reason, "unexplained");
});

test("a merge intent is done only when our commit was merged", () => {
  assert.deepEqual(judgeMerged({ number: 7, status: "merged", headSha: "a", createdAt: OPENED }, "a"), { kind: "done", result: "a" });
  assert.deepEqual(judgeMerged({ number: 7, status: "open", headSha: "a", createdAt: OPENED }, "a"), { kind: "not_done" });
  for (const pullRequest of [{ status: "merged", headSha: "b" }, { status: "closed", headSha: "a" }] as const) {
    const seen = judgeMerged({ number: 7, createdAt: OPENED, ...pullRequest }, "a");
    assert.equal(seen.kind === "refused" && seen.reason, "unexplained");
  }
});

test("an update intent is done once the pull request has another head", () => {
  assert.deepEqual(judgeUpdated({ number: 7, status: "open", headSha: "b", createdAt: OPENED }, "a"), { kind: "done", result: "b" });
  assert.deepEqual(judgeUpdated({ number: 7, status: "open", headSha: "a", createdAt: OPENED }, "a"), { kind: "not_done" });
  for (const status of ["merged", "closed"] as const) {
    const seen = judgeUpdated({ number: 7, status, headSha: "b", createdAt: OPENED }, "a");
    assert.equal(seen.kind === "refused" && seen.reason, "unexplained");
  }
});

for (const point of ["intent:update_branch", "effect:update_branch"]) {
  test(`a crash at ${point} updates the branch once, retests it and merges the new head`, async (t) => {
    const night = TestNight.with(t, { 1: { mainMovesWhenOpened: true } });
    await crash(night, point);
    const tested = candidateOf(night);
    assert.equal(await night.run(), "window_closed");
    assert.deepEqual(firstEnd(night), MERGED);
    const merged = candidateOf(night);
    assert.deepEqual(night.world.calls("update_branch").map(({ subject }) => subject), [`1 ${tested}`], "updated once");
    assert.deepEqual(night.world.parentsOf(merged)[0], tested);
    assert.deepEqual(night.world.calls("merge").map(({ subject }) => subject), [`1 ${merged}`]);
    assertOneOfEverything(night);
  });
}

test("another commit on the remote branch parks the job as a conflict", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:push");
  const branch = night.withStore((store) => branchName(store.jobs.all()[0]?.key ?? "", 1));
  night.world.change(() => ({ branches: { [branch]: { sha: OTHER, pushes: 1 } } }));
  assert.equal(await night.run(), "window_closed");
  assertParked(night, "conflict", true);
  assert.equal(night.world.state.branches[branch]?.sha, OTHER);
});

test("a merge with another commit cannot be explained and is critical", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:merge");
  night.world.change(({ pullRequests }) => ({
    pullRequests: pullRequests.map((item) => ({ ...item, status: "merged", headSha: OTHER, merges: 1 })),
  }));
  await night.run();
  assertParked(night, "unexplained", true);
  assert.equal(night.world.state.pullRequests[0]?.merges, 1);
});

test("an answer that is not recognised is unknown, never a no", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:merge");
  const real = night.adapters.codeHost;
  const pullRequest = async (): Promise<never> => ({ number: 1, status: "draft", headSha: "a" }) as never;
  night.adapters = { ...night.adapters, codeHost: Object.assign(Object.create(real) as CodeHost, { pullRequest }) };
  await night.run();
  assertParked(night, "unexplained", true);
  assert.equal(night.world.state.pullRequests[0]?.merges, 0);
});

const DAMAGE: Readonly<Record<string, readonly [sql: string, park: string, critical: boolean]>> = {
  "a checkpoint that does not fit the state": ["UPDATE jobs SET state = 'GATE_OK'", "unexplained", true],
  "a missing checkpoint": ["DELETE FROM checkpoints", "unexplained", true],
  "an unreadable checkpoint": ["UPDATE checkpoints SET body = '{'", "unexplained", true],
  "a checkpoint of other steps": ["UPDATE checkpoints SET workflow_hash = 'old'", "workflow_changed", false],
};

for (const [name, [sql, park, critical]] of Object.entries(DAMAGE)) {
  test(`${name} parks the job as ${park}`, async (t) => {
    const night = TestNight.with(t, { 1: {} });
    await crash(night, "state:VERIFYING");
    night.withStore((store) => store.db.prepare(sql).run());
    await night.run();
    assertParked(night, park, critical);
    assert.equal(night.world.calls("verifier").length, 0);
  });
}

test("a candidate that changed while the crew was down goes back to the Fixer", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "state:VERIFYING");
  const [worktree = ""] = readdirSync(night.folders.worktrees);
  appendFileSync(join(night.folders.worktrees, worktree, "library/module_1.py"), "edited = 1\n");
  await night.run();
  assert.deepEqual(firstEnd(night), MERGED);
  assert.equal(night.jobs()[0]?.attempts, 2);
});

const attemptStatuses = (night: TestNight): string[] =>
  night.withStore((store) => store.jobs.all().flatMap(({ key }) => store.attempts.ofJob(key).map(({ status }) => status)));

/** A Fixer that the crew's own stop ends, as a real one ends with 143 when the crew stops its process. */
function stopTheCrewInTheFixer(night: TestNight, stop: StopControl): void {
  const { builder } = night.adapters;
  let calls = 0;
  const fix: Builder["fix"] = async (context, brief) => {
    calls += 1;
    if (calls > 1) return builder.fix(context, brief);
    stop.ask({ reason: "operator_stop", note: "the test stops the crew" }, 0);
    await waitUntil("the crew cancels its commands", () => stop.cancel.aborted);
    return { exitCode: 143, classification: "cancelled", sessionId: "", tokens: null, finalText: "" };
  };
  night.adapters = { ...night.adapters, builder: { fix } };
}

test("a Fixer run the crew stopped itself is a used attempt", async (t) => {
  const night = TestNight.with(t, { 1: { exitCodes: [0] } });
  const stop = new StopControl();
  stopTheCrewInTheFixer(night, stop);
  assert.equal(await night.run({ stop }), "operator_stop");
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(attemptStatuses(night), ["killed", "running"]);
  assert.deepEqual(firstEnd(night), MERGED);
  const briefs = night.world.calls("fixer");
  assert.equal(briefs.length, 1, "only the second run reached the fake Tirion");
});

test("a Fixer run that a crash interrupted is a used attempt", async (t) => {
  const night = TestNight.with(t, { 1: { exitCodes: [1, 1, 0] } });
  await crash(night, "state:FIXING");
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(attemptStatuses(night), ["killed", "failed"], "the interrupted run is candidate 1 of 2");
  assert.deepEqual(firstEnd(night), ["PARKED", "attempts_exhausted"]);
});

test("a stored verdict for the same commit is used again", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "state:REVIEWING");
  const sha = candidateOf(night);
  night.withStore((store) => store.reviews.save({ sha, model: REVIEWER_MODEL, promptVersion: "1" }, { approved: true, reason: "" }));
  await night.run();
  assert.deepEqual(firstEnd(night), MERGED);
  assert.equal(night.world.calls("reviewer").length, 0);
});

test("a gate that is no longer OK stops a job after a restart", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "state:GATE_OK");
  const sha = candidateOf(night);
  const branch = night.withStore((store) => branchName(store.jobs.all()[0]?.key ?? "", 1));
  night.world.change(() => ({ gates: { [gateKey({ sha, branch })]: { sha, status: "ERROR", complete: true, problems: [] } } }));
  await night.run();
  assertParked(night, "gate_not_ok", false);
  // The candidate was pushed before its analysis, but no pull request is opened.
  assert.deepEqual(night.world.state.pullRequests, []);
});

for (const point of ["intent:push", "effect:push"]) {
  test(`a crash at ${point} resumes without pushing or analysing twice`, async (t) => {
    const night = TestNight.with(t, { 1: {} });
    await crash(night, point);
    assert.equal(night.world.calls("analyse").length, point === "effect:push" ? 1 : 0);
    assert.equal(await night.run(), "window_closed");
    assert.deepEqual(firstEnd(night), MERGED);
    assert.deepEqual(Object.values(night.world.state.branches).map(({ pushes }) => pushes), [1]);
    assert.equal(night.world.calls("analyse").length, 1);
    assertOneOfEverything(night);
    assertNothingRepeated(night);
  });
}

test("a failed attempt keeps its branch, and the next attempt pushes to its own", async (t) => {
  const night = TestNight.with(t, { 1: { gate: ["ERROR", "OK"] } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(firstEnd(night), MERGED);
  const key = night.withStore((store) => store.jobs.all()[0]?.key ?? "");
  const { branches, pullRequests } = night.world.state;
  assert.deepEqual(Object.keys(branches).sort(), [branchName(key, 1), branchName(key, 2)]);
  const [first, second] = night.withStore((store) => store.attempts.ofJob(key));
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(branches[branchName(key, 1)]?.pushes, 1);
  assert.notEqual(branches[branchName(key, 1)]?.sha, branches[branchName(key, 2)]?.sha);
  assert.deepEqual(pullRequests.map(({ branch }) => branch), [branchName(key, 2)]);
  assertOneOfEverything(night);
});

test("a refused credential ends the night as fatal, at once and without an incident", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  let pushes = 0;
  const real = night.adapters.codeHost;
  const push = async (): Promise<never> => {
    pushes += 1;
    throw new CredentialError({ variable: "NIGHTCREW_GITHUB_TOKEN", host: "github.com", method: "POST", path: "/git-receive-pack", status: 403 });
  };
  night.adapters = { ...night.adapters, codeHost: Object.assign(Object.create(real) as CodeHost, { push }) };
  assert.equal(await night.run(), "fatal");
  assert.equal(pushes, 1);
  const [stop] = night.events("crew.stop");
  assert.equal(stop?.result, "fatal");
  assert.equal(stop?.critical, true);
  assert.match(String(stop?.data?.["note"]), /refused NIGHTCREW_GITHUB_TOKEN/);
  assert.deepEqual(night.events("crew.incident"), []);
  const day = join(night.folders.runs, night.events()[0]?.time.slice(0, 10) ?? "");
  assert.deepEqual(readdirSync(day).filter((name) => name.startsWith("incident-")), []);
});

for (const point of ["state:DISCOVERED", "state:PLANNED", "state:LEASED"]) {
  test(`an issue that was closed after ${point} is superseded`, async (t) => {
    const night = TestNight.with(t, { 1: {} });
    await crash(night, point);
    night.world.change(() => ({ issues: [] }));
    await night.run();
    assert.deepEqual(firstEnd(night), ["SUPERSEDED", null]);
    assert.equal(night.world.calls("fixer").length, 0);
  });
}

test("a damaged mailbox file is kept as evidence and rebuilt", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "state:BREAKING");
  writeFileSync(join(night.folders.state, "mailbox.json"), "{ half a fi");
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(firstEnd(night), MERGED);
  assert.equal(night.events("mailbox.rebuilt")[0]?.critical, true);
  assert.ok(readdirSync(night.folders.state).some((file) => file.startsWith("mailbox.json.damaged-")));
});
