import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LIMITS } from "../../src/config/limits.js";
import { paceWait } from "../../src/omega/rounds.js";
import type { CrewServices } from "../../src/omega/services.js";
import type { NightLimit } from "../../src/store/night-counts.js";

const MINUTE = 60_000;
const START = Date.parse("2026-12-19T22:00:00.000Z");

/** Just what `paceWait` reads: the night's start, the counts so far, the limits and the time now. */
function servicesAt(elapsedMs: number, counts: Readonly<Record<NightLimit, number>>): CrewServices {
  const stub = {
    runId: "night-1",
    limits: DEFAULT_LIMITS,
    store: {
      runs: { startedAt: () => new Date(START).toISOString() },
      counts: { count: (limit: NightLimit) => counts[limit] },
    },
    adapters: { clock: { now: () => new Date(START + elapsedMs) } },
  };
  return stub as unknown as CrewServices;
}

test("the default limits allow 36 jobs, 72 Fixer runs, 25 pull requests and 15 merges a night", () => {
  assert.deepEqual(DEFAULT_LIMITS.perNight, { jobs: 36, fixerRuns: 72, pullRequests: 25, merges: 15 });
  assert.equal(DEFAULT_LIMITS.nightWindowMs, 8 * 60 * MINUTE);
});

test("with the default limits and an 8-hour window, the second merge is allowed at 32 minutes and not before", () => {
  const afterOneMerge = { jobs: 1, fixerRuns: 1, pullRequests: 1, merges: 1 };
  const secondMergeAt = START + 32 * MINUTE + 1;
  const waiting = { limit: "merges", blocked: ["merges"], until: secondMergeAt };
  assert.deepEqual(paceWait(servicesAt(31 * MINUTE, afterOneMerge)), waiting);
  assert.deepEqual(paceWait(servicesAt(32 * MINUTE, afterOneMerge)), waiting, "the share is still 1 at exactly 32 minutes");
  assert.equal(paceWait(servicesAt(secondMergeAt - START, afterOneMerge)), undefined);
});

test("with the default limits and an 8-hour window, the second job may start at 13 minutes 20 seconds and not before", () => {
  const afterOneJob = { jobs: 1, fixerRuns: 0, pullRequests: 0, merges: 0 };
  const secondJobAt = START + 13 * MINUTE + 20_000 + 1;
  const waiting = { limit: "jobs", blocked: ["jobs"], until: secondJobAt };
  assert.deepEqual(paceWait(servicesAt(13 * MINUTE, afterOneJob)), waiting);
  assert.deepEqual(paceWait(servicesAt(13 * MINUTE + 20_000, afterOneJob)), waiting, "the share is still 1 at exactly 13 minutes 20 seconds");
  assert.equal(paceWait(servicesAt(secondJobAt - START, afterOneJob)), undefined);
});
