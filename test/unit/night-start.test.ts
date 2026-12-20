import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test } from "node:test";
import type { StopReason } from "../../src/domain/stop-reasons.js";
import { localTime } from "../../src/report/local-time.js";
import { CONTINUED_RUN, NEW_RUN } from "../../src/report/morning-report.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { FakeSlack } from "../fakes/slack-server.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

const MINUTE = 60_000;
const WINDOW = FAST_LIMITS.nightWindowMs;
const plus = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

/**
 * An earlier start of night-1, `agoMs` before now, as a crew left it. No `stop` is a process that ended without a clean
 * stop (SIGKILL, power loss, an OOM kill). `olderCrew` records the stop the way a crew before this rule did: the run
 * stays open whatever the stop.
 */
function earlierStart(night: TestNight, agoMs: number, stop?: StopReason, olderCrew = false): string {
  const at = new Date(night.adapters.clock.now().getTime() - agoMs).toISOString();
  mkdirSync(night.folders.state, { recursive: true });
  night.withStore((store) => {
    const start = store.runs.begin("night-1", 700, at);
    if (stop === undefined) return;
    if (olderCrew) store.db.prepare("UPDATE starts SET ended_at = ?, stop_reason = ? WHERE start_id = ?").run(at, stop, start.id);
    else store.runs.end(start, stop, at);
  });
  return at;
}

function firstStart(night: TestNight): LogLine {
  const [start] = night.events("crew.start");
  assert.ok(start);
  return start;
}

/** The start opened a new night whose window counts from this start. */
function assertNewNight(night: TestNight): LogLine {
  const start = firstStart(night);
  assert.equal(start.result, NEW_RUN);
  assert.notEqual(start.run_id, "night-1");
  const startedAt = String(start.data?.["night_started_at"]);
  assert.equal(startedAt, night.withStore((store) => store.runs.startedAt(start.run_id)));
  assert.equal(start.data?.["window_end"], plus(startedAt, WINDOW), "a full window from this start");
  assert.match(String(start.data?.["night"]), /^This start opened a new night; its window ends at \d\d:\d\d UTC.*, in 2 h 0 min\.$/u);
  return start;
}

test("circuit_open, left open by an older crew, then a start later: the start opens a new night with a full window", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  earlierStart(night, 30 * MINUTE, "circuit_open", true);
  assert.equal(await night.run(), "window_closed");
  assertNewNight(night);
  const [closed, ...more] = night.events("night.closed");
  assert.deepEqual(more, []);
  assert.equal(closed?.result, "night night-1 was closed at the next start: it stopped with circuit_open, which finishes the night");
  assert.equal(closed?.data?.["reason"], "circuit_open");
  assert.equal(night.withStore((store) => store.runs.unfinished()), undefined);
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
});

test("a stop that needs a person, recorded by this crew, finishes the night, so a later start opens a new one", async (t) => {
  for (const reason of ["operator_stop", "crash_loop", "fatal", "circuit_open"] as const) {
    const night = TestNight.with(t, { 1: {} });
    earlierStart(night, 30 * MINUTE, reason);
    assert.equal(await night.run(), "window_closed", reason);
    assertNewNight(night);
    assert.deepEqual(night.events("night.closed"), [], "the night was finished at its stop");
  }
});

for (const stop of [undefined, "hangup", "stalled", "preflight_failed"] as const) {
  test(`${stop ?? "no stop recorded (SIGKILL)"} then a start: the same night goes on, with the window it already had`, async (t) => {
    const night = TestNight.with(t, { 1: {} });
    const began = earlierStart(night, 30 * MINUTE, stop);
    assert.equal(await night.run(), "window_closed");
    const starts = night.events("crew.start");
    assert.deepEqual(starts.map(({ result, run_id }) => [result, run_id]), [[CONTINUED_RUN, "night-1"]]);
    assert.equal(starts[0]?.data?.["night_started_at"], began);
    assert.equal(starts[0]?.data?.["window_end"], plus(began, WINDOW));
    assert.match(String(starts[0]?.data?.["night"]), /^This start continued the night that began at \d\d:\d\d UTC.*; its window ends at \d\d:\d\d UTC.*, in 1 h 30 min\.$/u);
    assert.deepEqual(night.events("night.closed"), []);
  });
}

test("an open night whose window has passed is closed late at the next start, and a new night opens", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const began = earlierStart(night, WINDOW + 10 * MINUTE);
  assert.equal(await night.run(), "window_closed");
  const start = assertNewNight(night);
  const [closed] = night.events("night.closed");
  assert.equal(closed?.result, `night night-1 was closed late, at the next start: its window ended at ${plus(began, WINDOW)}`);
  assert.deepEqual([closed?.run_id, closed?.data?.["run_id"], closed?.data?.["reason"]], [start.run_id, "night-1", "window_closed"]);
  assert.equal(night.withStore((store) => store.runs.unfinished()), undefined);
});

test("the start message says whether the night is new or continued, with its window end; a continued night is told once", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const began = earlierStart(night, 30 * MINUTE, "stalled");
  const options = { slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } };
  assert.equal(await night.run({ ...options, preflight: () => ["the disk is full"] }), "preflight_failed");
  assert.equal(await night.run(options), "window_closed");
  assert.deepEqual(night.events("crew.start").map(({ result }) => result), [CONTINUED_RUN, CONTINUED_RUN]);
  const started = slack.received().filter(({ body }) => body.text.includes("Night Crew started"));
  assert.equal(started.length, 1, "told once for the night");
  const shown = JSON.stringify(started[0]?.body);
  assert.ok(shown.includes(`This start continued the night that began at ${localTime(began, "UTC")}`), shown);
  assert.ok(shown.includes(`its window ends at ${localTime(plus(began, WINDOW), "UTC")}`), shown);

  const fresh = TestNight.with(t, { 1: {} });
  assert.equal(await fresh.run(options), "window_closed");
  const opened = slack.received().filter(({ body }) => body.text.includes("Night Crew started") && JSON.stringify(body).includes("This start opened a new night"));
  assert.equal(opened.length, 1, JSON.stringify(slack.received().map(({ body }) => body.text)));
});
