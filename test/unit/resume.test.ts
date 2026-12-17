import assert from "node:assert/strict";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { CodeHost } from "../../src/adapters/types.js";
import { judgeBranch, judgeFoundPullRequest, judgeMerged } from "../../src/omega/side-effects.js";
import { REVIEWER_MODEL } from "../fakes/adapters.js";
import { assertParked, candidateOf, crash } from "../support/crash.js";
import { TestNight } from "../support/night.js";

const OTHER = "f".repeat(40);
const MERGED = ["MERGED", null];

const firstEnd = (night: TestNight): unknown[] => [night.jobs()[0]?.state, night.jobs()[0]?.park];

test("a push intent is judged by the remote branch", () => {
  assert.deepEqual(judgeBranch("a", "a"), { kind: "done", result: "a" });
  assert.deepEqual(judgeBranch(undefined, "a"), { kind: "not_done" });
  const other = judgeBranch("b", "a");
  assert.equal(other.kind === "refused" && other.reason, "conflict");
});

test("a pull request intent adopts what exists, but not a closed one", () => {
  assert.deepEqual(judgeFoundPullRequest(undefined), { kind: "not_done" });
  assert.deepEqual(judgeFoundPullRequest({ number: 7, status: "open", headSha: "a" }), { kind: "done", result: "7" });
  const closed = judgeFoundPullRequest({ number: 7, status: "closed", headSha: "a" });
  assert.equal(closed.kind === "refused" && closed.reason, "unexplained");
});

test("a merge intent is done only when our commit was merged", () => {
  assert.deepEqual(judgeMerged({ number: 7, status: "merged", headSha: "a" }, "a"), { kind: "done", result: "a" });
  assert.deepEqual(judgeMerged({ number: 7, status: "open", headSha: "a" }, "a"), { kind: "not_done" });
  for (const pullRequest of [{ status: "merged", headSha: "b" }, { status: "closed", headSha: "a" }] as const) {
    const seen = judgeMerged({ number: 7, ...pullRequest }, "a");
    assert.equal(seen.kind === "refused" && seen.reason, "unexplained");
  }
});

test("another commit on the remote branch parks the job as a conflict", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:push");
  const branch = night.withStore((store) => `night-crew/${store.jobs.all()[0]?.key}`);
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
  night.world.change(() => ({ gates: { [sha]: { sha, status: "ERROR", complete: true, problems: [] } } }));
  await night.run();
  assertParked(night, "gate_not_ok", false);
  assert.deepEqual(night.world.state.branches, {});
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
