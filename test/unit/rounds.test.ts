import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { systemClock } from "../../src/util/clock.js";
import { commitId } from "../fakes/world.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";
import { waitUntil } from "../support/wait.js";

const SHARED = "library/shared.py";

const withLimit = (limit: keyof typeof FAST_LIMITS.perNight, value: number) => ({
  limits: { ...FAST_LIMITS, perNight: { ...FAST_LIMITS.perNight, [limit]: value } },
});

function jobsOf(night: TestNight): { issue: string; state: string; round: number | null; attempts: number }[] {
  return night.withStore((store) =>
    store.jobs.all().map((job) => ({
      issue: job.issueKey,
      state: job.state,
      round: job.plannedRound,
      attempts: store.attempts.ofJob(job.key).length,
    })),
  );
}

const merged = (night: TestNight): { issue: string; round: number | null }[] =>
  jobsOf(night)
    .filter(({ state }) => state === "MERGED")
    .map(({ issue, round }) => ({ issue, round }))
    .sort((a, b) => a.issue.localeCompare(b.issue, "en"));

test("two issues in one file are both merged in one night, in two rounds", async (t) => {
  const night = TestNight.with(t, { 1: { file: SHARED }, 2: { file: SHARED } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(merged(night), [
    { issue: "AZ-1", round: 1 },
    { issue: "AZ-2", round: 2 },
  ]);
  assert.deepEqual(night.events("invariant.broken"), []);
});

test("two jobs for the same file are never planned in the same round", async (t) => {
  const night = TestNight.with(t, { 1: { file: SHARED }, 2: { file: SHARED }, 3: { file: SHARED }, 4: {} });
  assert.equal(await night.run(), "window_closed");
  const plans = night.events("step.done").filter(({ data }) => data?.["step"] === "plan");
  assert.equal(plans[0]?.data?.["waiting_for_file"], 2);
  const planned = night.withStore((store) =>
    store.db.prepare("SELECT planned_round, file, COUNT(*) AS jobs FROM jobs WHERE planned_round IS NOT NULL GROUP BY 1, 2").all(),
  );
  assert.ok(planned.every((row) => row["jobs"] === 1), JSON.stringify(planned));
  assert.equal(merged(night).length, 4);
  assert.deepEqual(night.events("invariant.broken"), []);
});

test("a job that had no room in round 1 is done in round 2", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {}, 3: {} });
  const hooks = {
    reached: async (point: string) => {
      if (point !== "state:MERGED") return;
      // The second planned job loses its reason to exist, so it never starts and its room is free again.
      night.world.change(({ scripts }) => ({ scripts: { ...scripts, "AZ-2": { ...scripts["AZ-2"]!, open: false } } }));
    },
  };
  assert.equal(await night.run({ ...withLimit("jobs", 2), hooks }), "window_closed");
  const [plan] = night.events("step.done").filter(({ data }) => data?.["step"] === "plan");
  assert.deepEqual([plan?.data?.["planned"], plan?.data?.["waiting_for_room"]], [2, 1]);
  assert.deepEqual(merged(night), [
    { issue: "AZ-1", round: 1 },
    { issue: "AZ-3", round: 2 },
  ]);
  assert.deepEqual(jobsOf(night).find(({ issue }) => issue === "AZ-2")?.state, "SUPERSEDED");
});

test("a job that had no room on one night is found again and done on the next night", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  assert.equal(await night.run(withLimit("jobs", 1)), "window_closed");
  assert.deepEqual(jobsOf(night).map(({ issue, state }) => [issue, state]), [["AZ-1", "MERGED"], ["AZ-2", "DISCOVERED"]]);
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(merged(night).map(({ issue }) => issue), ["AZ-1", "AZ-2"]);
});

test("a planned job carried into the next night is superseded at lease when its file changed, and the open issue is planned again", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  assert.equal(await night.run(withLimit("fixerRuns", 1)), "window_closed");
  assert.deepEqual(jobsOf(night).map(({ state }) => state), ["MERGED", "PLANNED"]);
  night.world.change(({ commits, mainSha }) => {
    const files = { ...commits[mainSha], "library/module_2.py": "changed = 2\nunused = 1\n" };
    const sha = commitId(files, mainSha);
    return { commits: { ...commits, [sha]: files }, mainSha: sha };
  });

  assert.equal(await night.run(), "window_closed");
  const second = jobsOf(night).filter(({ issue }) => issue === "AZ-2");
  assert.deepEqual(
    second.map(({ state, attempts }) => [state, attempts]).sort(),
    [["MERGED", 1], ["SUPERSEDED", 0]],
    "the carried job is never fixed, and the new one is",
  );
  assert.equal(second.find(({ state }) => state === "MERGED")?.round, 2, "the new job waits for the file until round 2");
});

test("an empty plan makes the crew idle, and it scouts again after the idle wait until the window closes", async (t) => {
  const night = TestNight.with(t, {});
  assert.equal(await night.run(), "window_closed");
  const starts = night.events("round.start").map(({ time }) => Date.parse(time));
  assert.ok(starts.length >= 3, `${starts.length} rounds`);
  for (let index = 1; index < starts.length; index += 1) {
    assert.ok((starts[index] ?? 0) - (starts[index - 1] ?? 0) >= FAST_LIMITS.idleRescanMs, "the next scout waits for the idle time");
  }
  assert.ok(night.events("crew.idle").length >= starts.length - 1);
  assert.equal(night.world.calls("scout").length, starts.length);
});

test("a stop request during a wait ends the night at once", async (t) => {
  const night = TestNight.with(t, {});
  night.adapters = { ...night.adapters, clock: systemClock };
  const running = night.run();
  await waitUntil("the crew is idle", () => night.events("crew.idle").length > 0);
  const asked = Date.now();
  writeFileSync(join(night.folders.state, "STOP"), "");
  assert.equal(await running, "operator_stop");
  assert.ok(Date.now() - asked < 10_000, "the wait of half an hour was cut short");
});
