import assert from "node:assert/strict";
import { test } from "node:test";
import type { CodeHost } from "../../src/adapters/types.js";
import { TestNight } from "../support/night.js";

interface Unclear {
  /** GitHub gives no answer about the pull request while this is true. */
  blind: boolean;
  merges: number;
}

/**
 * The merge call gets no clear answer: it merges (or not), then the connection is lost, and GitHub gives no answer about
 * the pull request until the job is parked, so the job parks with its merge intent open.
 */
function unclearMerge(night: TestNight, { merged, answerLater }: { readonly merged: boolean; readonly answerLater: boolean }): Unclear {
  const real = night.adapters.codeHost;
  const unclear: Unclear = { blind: false, merges: 0 };
  const codeHost = Object.assign(Object.create(real) as CodeHost, {
    merge: async (request: Parameters<CodeHost["merge"]>[0]) => {
      unclear.merges += 1;
      if (merged) await real.merge(request);
      unclear.blind = true;
      throw new Error("the connection was lost");
    },
    pullRequest: async (number: number) => {
      if (unclear.blind) throw new Error("the answer was cut off");
      return real.pullRequest(number);
    },
  });
  night.adapters = { ...night.adapters, codeHost };
  if (answerLater) {
    const hooks = { reached: async (point: string): Promise<void> => void (point === "state:PARKED" && (unclear.blind = false)) };
    Object.assign(unclear, { hooks });
  }
  return unclear;
}

const hooksOf = (unclear: Unclear): { reached: (point: string) => Promise<void> } =>
  (unclear as Unclear & { hooks?: { reached: (point: string) => Promise<void> } }).hooks ?? { reached: async () => undefined };

const openMergeIntents = (night: TestNight): number => night.withStore((store) => store.intents.open().filter(({ kind }) => kind === "merge").length);

test("a merge that got no clear answer and did merge makes the parked job MERGED at the next round, with the real merge commit and main's gate checked, and is never sent again", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const unclear = unclearMerge(night, { merged: true, answerLater: true });
  assert.equal(await night.run({ hooks: hooksOf(unclear) }), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["MERGED", null]]);
  assert.equal(unclear.merges, 1, "the merge was sent once");
  assert.equal(night.world.state.pullRequests[0]?.merges, 1);
  assert.equal(openMergeIntents(night), 0);
  const parkedFirst = night.events("job.state").find(({ data }) => data?.["state"] === "PARKED");
  assert.equal(parkedFirst?.data?.["park"], "unexplained");
  const [reconciled] = night.events("intent.reconciled");
  assert.equal(reconciled?.result, "merge: done");
  assert.equal(reconciled?.data?.["merged_sha"], night.world.state.mainSha);
  const step = night.events("step.done").findLast(({ data }) => data?.["step"] === "merge");
  assert.equal(step?.data?.["merged_sha"], night.world.state.mainSha);
  assert.equal(step?.data?.["reconciled"], true);
  const main = night.events("gate.main").filter(({ data }) => data?.["when"] === "after_merge");
  assert.equal(main.length, 1, "main's gate is checked once, after the merge was found");
  assert.equal(main[0]?.data?.["sha"], night.world.state.mainSha);
  assert.match(night.report(), /1 merged|merged/iu);
});

test("a merge that got no clear answer and did not merge leaves the job parked, asks once and never sends the merge again", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const unclear = unclearMerge(night, { merged: false, answerLater: true });
  assert.equal(await night.run({ hooks: hooksOf(unclear) }), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["PARKED", "unexplained"]]);
  assert.equal(unclear.merges, 1, "only the job's own call, none from the reconcile");
  assert.equal(night.world.state.pullRequests[0]?.merges ?? 0, 0);
  assert.equal(openMergeIntents(night), 0, "resolved, so it is asked once");
  assert.deepEqual(night.events("intent.reconciled").map(({ result }) => result), ["merge: not_done"]);
  assert.equal(night.events("gate.main").filter(({ data }) => data?.["when"] === "after_merge").length, 0);
});

test("while GitHub gives no answer, the job stays parked with its intent open and is asked again at each round", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const unclear = unclearMerge(night, { merged: true, answerLater: false });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["PARKED", "unexplained"]]);
  assert.equal(unclear.merges, 1);
  assert.equal(openMergeIntents(night), 1);
  const asked = night.events("intent.reconciled");
  assert.ok(asked.length >= 2, `asked at each round: ${asked.length}`);
  assert.ok(asked.every(({ result }) => result === "merge: no_answer"));
});
