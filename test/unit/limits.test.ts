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

test("the default limits allow 10 merges and 15 pull requests a night, with jobs and Fixer runs unchanged", () => {
  assert.deepEqual(DEFAULT_LIMITS.perNight, { jobs: 20, fixerRuns: 40, pullRequests: 15, merges: 10 });
  assert.equal(DEFAULT_LIMITS.nightWindowMs, 8 * 60 * MINUTE);
});

test("with the default limits and an 8-hour window, the second merge is allowed at 48 minutes and not before", () => {
  const afterOneMerge = { jobs: 1, fixerRuns: 1, pullRequests: 1, merges: 1 };
  const secondMergeAt = START + 48 * MINUTE + 1;
  const waiting = { limit: "merges", blocked: ["merges"], until: secondMergeAt };
  assert.deepEqual(paceWait(servicesAt(47 * MINUTE, afterOneMerge)), waiting);
  assert.deepEqual(paceWait(servicesAt(48 * MINUTE, afterOneMerge)), waiting, "the share is still 1 at exactly 48 minutes");
  assert.equal(paceWait(servicesAt(secondMergeAt - START, afterOneMerge)), undefined);
});
