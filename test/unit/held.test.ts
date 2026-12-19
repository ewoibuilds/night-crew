import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AUTONOMY } from "../../src/config/autonomy.js";
import type { CrewHooks } from "../../src/omega/services.js";
import { HOLD_MERGES_NOTE, holdMergesFile } from "../../src/process/hold-merges.js";
import { crash } from "../support/crash.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

const PR_ONLY_FILE = "library/settings_1.txt";

const counts = (night: TestNight, since = "") =>
  night.withStore((store) => ({ pullRequests: store.counts.count("pullRequests", since), merges: store.counts.count("merges", since) }));

const heldState = (night: TestNight, issueKey: string) =>
  night.withStore((store) => {
    const job = store.jobs.all().find((item) => item.issueKey === issueKey);
    assert.ok(job !== undefined, issueKey);
    return {
      state: job.state,
      heldBy: job.heldBy,
      kind: job.changeKind,
      mode: job.autonomyMode,
      mergeIntents: store.intents.ofJob(job.key, "merge").length,
      updateIntents: store.intents.ofJob(job.key, "update_branch").length,
    };
  });

test("a pr-only job opens its pull request, never merges, ends held for a person and uses no merge from the cap", async (t) => {
  const night = TestNight.with(t, { 1: { file: PR_ONLY_FILE } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "HELD_FOR_PERSON", park: null, attempts: 1 }]);
  assert.deepEqual(heldState(night, "AZ-1"), { state: "HELD_FOR_PERSON", heldBy: "policy", kind: "other", mode: "pr-only", mergeIntents: 0, updateIntents: 0 });
  assert.deepEqual(night.world.calls("merge"), []);
  assert.deepEqual(night.world.calls("update_branch"), []);
  assert.deepEqual(counts(night), { pullRequests: 1, merges: 0 });
  assert.deepEqual(night.world.state.pullRequests.map(({ status, merges }) => [status, merges]), [["open", 0]]);

  const steps = night.events("step.done").map(({ result }) => result);
  assert.ok(steps.includes("open_pr: passed"));
  assert.ok(steps.includes("update: held"), "the job stops at update, before any branch update");
  for (const step of ["retest", "merge_check", "merge"]) assert.ok(!steps.some((result) => result?.startsWith(`${step}:`)), step);
  const held = night.events("job.state").find(({ data }) => data?.["state"] === "HELD_FOR_PERSON");
  assert.equal(held?.data?.["note"], "held for a person by policy: other changes are pr-only");
  assert.deepEqual([held?.data?.["held"], held?.data?.["kind"], held?.data?.["mode"]], ["policy", "other", "pr-only"]);
});

test("a library diff over 30 changed lines opens its pull request and is held for a person at the merge decision", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { builder } = night.adapters;
  const fix: typeof builder.fix = async (context, brief) => {
    const result = await builder.fix(context, brief);
    appendFileSync(join(context.worktree, "library/module_1.py"), Array.from({ length: 30 }, (_, index) => `value_${index} = ${index}\n`).join(""));
    return result;
  };
  night.adapters = { ...night.adapters, builder: { fix } };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(heldState(night, "AZ-1"), { state: "HELD_FOR_PERSON", heldBy: "policy", kind: "library", mode: "automerge", mergeIntents: 0, updateIntents: 0 });
  assert.equal(night.withStore((store) => store.jobs.all()[0]?.diffLines), 31);
  assert.deepEqual(night.world.calls("merge"), []);
  const held = night.events("job.state").find(({ data }) => data?.["state"] === "HELD_FOR_PERSON");
  assert.equal(held?.data?.["note"], "held for a person by policy: a library diff of 31 changed lines is pr-only (the limit for a merge is 30)");
  assert.deepEqual([held?.data?.["kind"], held?.data?.["mode"]], ["library", "pr-only"]);
});

test("a kind of change the table skips is skipped by the Planner with the policy as its reason, and the night goes on", async (t) => {
  const night = TestNight.with(t, { 1: { file: "docs/guide.rst" }, 2: {} });
  assert.equal(await night.run({ autonomy: { ...AUTONOMY, docs: "skip" } }), "window_closed");
  assert.deepEqual(night.jobs(), [
    { issue: "AZ-1", state: "SKIPPED", park: null, attempts: 0 },
    { issue: "AZ-2", state: "MERGED", park: null, attempts: 1 },
  ]);
  const skipped = night.events("job.state").find(({ data }) => data?.["state"] === "SKIPPED");
  assert.equal(skipped?.data?.["note"], "docs changes are skipped by policy");
  assert.deepEqual([skipped?.data?.["kind"], skipped?.data?.["mode"]], ["docs", "skip"]);
  assert.equal(night.world.state.pullRequests.length, 1);
});

test("state/HOLD_MERGES turned on at merge_check holds that merge, the night goes on, and turned off the next job merges", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const file = holdMergesFile(night.folders.state);
  let checks = 0;
  const hooks: CrewHooks = {
    reached: async (point) => {
      if (point === "step:merge_check" && (checks += 1) === 1) writeFileSync(file, "");
      if (point === "state:HELD_FOR_PERSON") rmSync(file);
    },
  };
  assert.equal(await night.run({ hooks }), "window_closed");
  assert.deepEqual(night.jobs(), [
    { issue: "AZ-1", state: "HELD_FOR_PERSON", park: null, attempts: 1 },
    { issue: "AZ-2", state: "MERGED", park: null, attempts: 1 },
  ]);
  assert.deepEqual(heldState(night, "AZ-1"), { state: "HELD_FOR_PERSON", heldBy: "switch", kind: "library", mode: "automerge", mergeIntents: 0, updateIntents: 0 });
  assert.equal(night.world.calls("merge").length, 1, "only the second job called merge");
  assert.deepEqual(counts(night), { pullRequests: 2, merges: 1 });
  assert.deepEqual(night.world.state.pullRequests.map(({ status }) => status), ["open", "merged"]);
  const held = night.events("job.state").find(({ data }) => data?.["state"] === "HELD_FOR_PERSON");
  assert.equal(held?.data?.["note"], HOLD_MERGES_NOTE);
  assert.ok(night.events("step.done").some(({ result }) => result === "merge: held"), "the merge step read the switch just before the merge");
});

test("a kill between the merge intent and the merge, then the switch turned on while down: the restart holds the job and merges nothing", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:merge");
  assert.deepEqual(night.world.calls("merge"), [], "killed before the PUT");
  writeFileSync(holdMergesFile(night.folders.state), "");
  assert.equal(await night.run(), "window_closed");

  assert.deepEqual(night.world.calls("merge"), []);
  assert.deepEqual(night.world.state.pullRequests.map(({ status, merges }) => [status, merges]), [["open", 0]]);
  const state = heldState(night, "AZ-1");
  assert.deepEqual([state.state, state.heldBy, state.mergeIntents], ["HELD_FOR_PERSON", "switch", 1]);
  const intents = night.withStore((store) => store.intents.ofJob(store.jobs.all()[0]?.key ?? "", "merge").map(({ result }) => result));
  assert.deepEqual(intents, ["refused: held by switch"]);
  assert.ok(night.events("step.done").some(({ result }) => result === "merge: held"));
});

test("a kill between the merge intent and the merge with the switch off: the restart merges once", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "intent:merge");
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 1 }]);
  assert.equal(night.world.calls("merge").length, 1);
  assert.deepEqual(night.world.state.pullRequests.map(({ status, merges }) => [status, merges]), [["merged", 1]]);
});

test("a kill after the merge, then the switch turned on while down: the merged pull request is settled, never held", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "effect:merge");
  writeFileSync(holdMergesFile(night.folders.state), "");
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 1 }]);
  assert.equal(night.world.calls("merge").length, 1);
});

test("state/HOLD_MERGES present when a job reaches update holds it before any update of its branch", async (t) => {
  const night = TestNight.with(t, { 1: { mainMovesWhenOpened: true } });
  const file = holdMergesFile(night.folders.state);
  const hooks: CrewHooks = {
    reached: async (point) => {
      if (point === "step:open_pr") writeFileSync(file, "");
    },
  };
  assert.equal(await night.run({ hooks, limits: FAST_LIMITS }), "window_closed");
  assert.deepEqual(heldState(night, "AZ-1"), { state: "HELD_FOR_PERSON", heldBy: "switch", kind: "library", mode: "automerge", mergeIntents: 0, updateIntents: 0 });
  assert.deepEqual(night.world.calls("update_branch"), [], "main moved, but the branch was not updated");
  assert.deepEqual(night.world.calls("merge"), []);
});
