import assert from "node:assert/strict";
import { test } from "node:test";
import type { TirionResult } from "../../src/adapters/tirion-result.js";
import { judgeStall, STALL_GRACE_MS } from "../../src/agents/sentinel.js";
import { STOP_EXIT_CODES } from "../../src/domain/stop-reasons.js";
import { wasCrash } from "../../src/store/runs.js";
import { FakeSlack } from "../fakes/slack-server.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";
import { SkipClock } from "../support/skip-clock.js";
import { waitUntil } from "../support/wait.js";

const MINUTE = 60_000;
const LIMIT = FAST_LIMITS.stepTimeoutMs + STALL_GRACE_MS;
const START = Date.parse("2026-12-20T01:00:00.000Z");

test("a wait the crew records is never a stall, and the age counts from its end", () => {
  const stepTimeoutMs = FAST_LIMITS.stepTimeoutMs;
  const old = START - 3 * LIMIT;
  assert.equal(judgeStall({ updatedAtMs: old, nowMs: START, waits: { active: 1, endedAtMs: undefined }, stepTimeoutMs }), "moving", "during a model wait");
  assert.equal(judgeStall({ updatedAtMs: old, nowMs: START, waits: { active: 0, endedAtMs: START - MINUTE }, stepTimeoutMs }), "moving", "just after it");
  assert.equal(judgeStall({ updatedAtMs: START, nowMs: START + LIMIT, waits: { active: 0, endedAtMs: undefined }, stepTimeoutMs }), "moving");
  assert.equal(judgeStall({ updatedAtMs: START, nowMs: START + LIMIT + 1, waits: { active: 0, endedAtMs: undefined }, stepTimeoutMs }), "stalled");
  assert.equal(judgeStall({ updatedAtMs: START, nowMs: START + 2 * LIMIT, waits: { active: 0, endedAtMs: undefined }, stepTimeoutMs }), "stalled");
  assert.equal(judgeStall({ updatedAtMs: START, nowMs: START + 2 * LIMIT + 1, waits: { active: 0, endedAtMs: undefined }, stepTimeoutMs }), "stop");
});

test("a stall stop counts toward the crash loop, and a stop of the crew's own does not", () => {
  const start = { id: 1, runId: "run", endedAt: "2026-12-20T01:00:00.000Z" };
  assert.equal(wasCrash({ ...start, stopReason: "stalled" } as Parameters<typeof wasCrash>[0]), true);
  assert.equal(wasCrash({ ...start, stopReason: "window_closed" } as Parameters<typeof wasCrash>[0]), false);
});

test("a job that stops moving is one critical line and one Slack message, then a stop that systemd restarts", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const clock = night.adapters.clock;
  assert.ok(clock instanceof SkipClock);
  let started = false;
  // A Fixer that never answers until the crew cancels it.
  const fix = (context: { readonly signal: AbortSignal }): Promise<TirionResult> =>
    new Promise((_resolve, reject) => {
      started = true;
      context.signal.addEventListener("abort", () => reject(new Error("the run was cancelled")), { once: true });
    });
  night.adapters = { ...night.adapters, builder: { fix } };
  const running = night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } });

  await waitUntil("the Fixer runs", () => started);
  clock.skip(LIMIT + 5 * MINUTE);
  await waitUntil("the stall is noticed", () => night.events("job.stalled").length > 0);
  clock.skip(LIMIT);
  assert.equal(await running, "stalled");

  const stalled = night.events("job.stalled");
  assert.equal(stalled.length, 1, "once per job and step");
  assert.equal(stalled[0]?.critical, true);
  assert.equal(stalled[0]?.data?.["step"], "fix");
  const stop = night.events("crew.stop").at(-1);
  assert.equal(stop?.data?.["exit"], STOP_EXIT_CODES.stalled);
  assert.ok(![0, 3, 4].includes(STOP_EXIT_CODES.stalled), "an exit code systemd restarts");
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, JSON.stringify(critical.map(({ body }) => body.text)));
  assert.match(critical[0]?.body.text ?? "", /A job stopped moving/u);
});
