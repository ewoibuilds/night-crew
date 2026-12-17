import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../src/util/hash.js";
import { commitId, type FakeWorld } from "../fakes/world.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

/** Moves main on by a commit that SonarQube has not analysed yet. */
function moveMain(world: FakeWorld, file: string, content: string): string {
  const before = world.state.mainSha;
  world.change(({ commits, mainSha }) => {
    const files = { ...commits[mainSha], [file]: content };
    const sha = commitId(files, mainSha);
    return { commits: { ...commits, [sha]: files }, mainSha: sha };
  });
  return before;
}

const keysOf = (night: TestNight): { issue: string; hash: string }[] =>
  night.withStore((store) => store.jobs.all().map(({ issueKey, fileHash }) => ({ issue: issueKey, hash: fileHash })));

test("an analysis of an old commit is waited for, and the analysis of main's head is used", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  moveMain(night.world, "library/other.py", "x = 1\n");
  night.world.change(() => ({ analysisLag: 2 }));
  // The polls skip ahead, so a deadline of ten minutes passes in moments when nothing comes.
  await night.run({ limits: { ...FAST_LIMITS, gateTimeoutMs: 10 * 60_000, gatePollMs: 60_000 } });

  const lines = night.events();
  const scouted = lines.findIndex(({ event, data }) => event === "step.done" && data?.["step"] === "scout");
  const [waiting, ...more] = lines.slice(0, scouted).filter(({ event }) => event === "scout.waiting");
  assert.equal(more.length, 0, "the wait of round 1 is written once");
  assert.notEqual(waiting?.data?.["analysed"], waiting?.data?.["head"]);
  assert.deepEqual(night.events("scout.stale"), []);
  const head = night.world.files(String(waiting?.data?.["head"]));
  assert.deepEqual(keysOf(night), [{ issue: "AZ-1", hash: sha256(head["library/module_1.py"] ?? "") }]);
  assert.equal(night.jobs()[0]?.state, "MERGED");
});

test("after the gate deadline only files that are the same in the analysed commit and on main are planned", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const analysed = moveMain(night.world, "library/module_2.py", "changed = 2\n");
  night.world.change(() => ({ analysisLag: 1_000 }));
  await night.run();

  const [stale] = night.events("scout.stale");
  assert.deepEqual(
    [stale?.data?.["analysed"], stale?.data?.["kept"], stale?.data?.["dropped"]],
    [analysed, 1, 1],
  );
  const atAnalysis = night.world.files(analysed)["library/module_1.py"] ?? "";
  assert.deepEqual(keysOf(night)[0], { issue: "AZ-1", hash: sha256(atAnalysis) });
  assert.ok(keysOf(night).every(({ issue }) => issue === "AZ-1"), "the issue in the changed file is never planned");
  assert.ok(night.events("scout.waiting").length >= 1);
});
