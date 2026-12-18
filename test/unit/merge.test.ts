import assert from "node:assert/strict";
import { test } from "node:test";
import type { CodeHost, CrewAdapters, GateTarget } from "../../src/adapters/types.js";
import type { GateReading } from "../../src/domain/gate.js";
import { branchName } from "../../src/domain/job-key.js";
import { refuseMerge, type MergeFacts } from "../../src/domain/merge-check.js";
import { assertParked, crash } from "../support/crash.js";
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

const moveMain = (night: TestNight): void =>
  night.world.change(({ commits, mainSha }) => ({ mainSha: OTHER, commits: { ...commits, [OTHER]: commits[mainSha] ?? {} } }));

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

test("no merge when main moved after the candidate was verified", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  afterOpening(night, moveMain);
  await night.run();
  assertNothingMerged(night);
  assertParked(night, "main_moved", false);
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

test("the merge check reads the analysis of the attempt branch, never main's", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { read } = night.adapters.gate;
  const targets: GateTarget[] = [];
  changeGate(night, async (target) => {
    if (night.world.state.pullRequests.length > 0) targets.push(target);
    return read(target);
  });
  await night.run();
  const key = night.withStore((store) => store.jobs.all()[0]?.key ?? "");
  assert.ok(targets.length > 0);
  assert.deepEqual(new Set(targets.map(({ branch }) => branch)), new Set([branchName(key, 1)]));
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
});

test("an open merge intent is checked again after a restart, and does not merge when main moved", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:merge");
  moveMain(night);
  assert.equal(await night.run(), "window_closed");
  assertNothingMerged(night);
  assertParked(night, "main_moved", false);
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
