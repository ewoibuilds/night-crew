import assert from "node:assert/strict";
import { test } from "node:test";
import type { CrewLimits } from "../../src/config/limits.js";
import type { NightLimit } from "../../src/store/night-counts.js";
import type { Clock } from "../../src/util/clock.js";
import { asIfKilled } from "../support/crash.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

const WINDOW = FAST_LIMITS.nightWindowMs;

const limitsWith = (limit: NightLimit, value: number): CrewLimits => ({
  ...FAST_LIMITS,
  perNight: { ...FAST_LIMITS.perNight, [limit]: value },
});

/** A clock that fails on its first long sleep, so the crew crashes while it waits. */
function crashingClock(base: Clock): Clock {
  return {
    now: () => base.now(),
    monoMs: () => base.monoMs(),
    sleep: async (ms, signal) => {
      if (ms >= 10 * 60_000) throw new Error("the test stops the crew during a wait");
      await base.sleep(ms, signal);
    },
  };
}

/** Runs the night until it is killed in its first long wait, then lets it go on with the usual clock. */
async function crashInAWait(night: TestNight, limits: CrewLimits): Promise<void> {
  const clock = night.adapters.clock;
  night.adapters = { ...night.adapters, clock: crashingClock(clock) };
  assert.equal(await night.run({ limits }), "fatal");
  asIfKilled(night);
  night.adapters = { ...night.adapters, clock };
}

/**
 * When the night started: its first run's `started_at`, the time its window is counted from. The first log line is
 * written later, after the run row is committed, so it is not the start of the window.
 */
function nightStart(night: TestNight): number {
  return night.withStore((store) => {
    const [run] = store.db.prepare("SELECT started_at FROM runs ORDER BY started_at LIMIT 1").all();
    return Date.parse(String(run?.["started_at"]));
  });
}

/** How long after the start of the night each job was leased, in order. */
function leasedAfter(night: TestNight): number[] {
  const start = nightStart(night);
  return night.withStore((store) => {
    const rows = store.db
      .prepare("SELECT MIN(at) AS at FROM transitions WHERE from_state = 'PLANNED' AND to_state = 'LEASED' GROUP BY job_key ORDER BY 1")
      .all();
    return rows.map((row) => Date.parse(String(row["at"])) - start);
  });
}

test("with a skipping clock, no job starts before its share of the window", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {}, 3: {} });
  const limit = 3;
  assert.equal(await night.run({ limits: limitsWith("jobs", limit) }), "window_closed");
  const leased = leasedAfter(night);
  assert.equal(leased.length, limit);
  leased.forEach((elapsed, started) => {
    const share = Math.max(1, Math.ceil((limit * elapsed) / WINDOW));
    assert.ok(started < share, `job ${started + 1} started after ${elapsed} ms, when the share was ${share}`);
  });
  const waits = night.events("round.wait").filter(({ data }) => data?.["limit"] === "jobs");
  assert.ok(waits.length > 0, "the crew wrote why it waited");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "MERGED", "MERGED"]);
});

test("a crash during a pacing wait keeps waiting, with the counts from the database", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const limits = limitsWith("jobs", 2);
  await crashInAWait(night, limits);
  const [before] = night.events("round.wait");
  assert.equal(before?.data?.["limit"], "jobs");
  assert.deepEqual(night.jobs().map(({ attempts }) => attempts), [1, 0], "the second job waits for its share");

  assert.equal(await night.run({ limits }), "window_closed");
  const after = night.events("round.wait").slice(1);
  assert.ok(night.events("crew.resumed").length > 0);
  assert.equal(after[0]?.data?.["until"], before?.data?.["until"], "the restart waits for the same time");
  const [, second] = leasedAfter(night);
  assert.ok(second !== undefined && second > WINDOW / 2, `the second job started after ${second} ms`);
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "MERGED"]);
});

const NAMES: Readonly<Record<NightLimit, string>> = {
  jobs: "jobs",
  fixerRuns: "Fixer runs",
  pullRequests: "pull requests",
  merges: "merges",
};

for (const [limit, name] of Object.entries(NAMES) as [NightLimit, string][]) {
  test(`a used-up limit of ${name} starts no new job, and the night ends at its window with a note that names it`, async (t) => {
    const night = TestNight.with(t, { 1: {}, 2: {} });
    const limits = limitsWith(limit, 1);
    assert.equal(await night.run({ limits }), "window_closed");
    assert.deepEqual(night.jobs().map(({ attempts }) => attempts), [1, 0], "only one job started");
    const note = String(night.events("crew.stop").at(-1)?.data?.["note"]);
    assert.match(note, new RegExp(`used up: all 1 ${name} at \\d{4}-\\d\\d-\\d\\dT`));
    const [reached] = night.events("limit.reached");
    assert.equal(reached?.data?.["limit"], limit);
    const stoppedAfter = Date.parse(String(night.events("crew.stop").at(-1)?.time)) - nightStart(night);
    assert.ok(stoppedAfter >= WINDOW, `the night stopped ${stoppedAfter} ms after its start, before its window of ${WINDOW} ms`);
  });

  test(`a used-up limit of ${name} still holds after a restart`, async (t) => {
    const night = TestNight.with(t, { 1: {}, 2: {} });
    const limits = limitsWith(limit, 1);
    await crashInAWait(night, limits);
    assert.equal(night.events("limit.reached").length, 1);
    assert.equal(await night.run({ limits }), "window_closed");
    assert.deepEqual(night.jobs().map(({ attempts }) => attempts), [1, 0], "no new job after the restart");
    assert.equal(night.events("limit.reached").length, 2, "the restart counts the limit from the database");
    assert.match(String(night.events("crew.stop").at(-1)?.data?.["note"]), new RegExp(`used up: all 1 ${name} at `));
  });
}
