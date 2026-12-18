import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { hourFile, listLogFiles, readCompleteLines } from "../../src/runlog/log-files.js";
import type { SkipClock } from "../support/skip-clock.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

const QUIET_MS = 65 * 60_000;

test("crew.alive lines fill a quiet stretch, in an hour file of their own", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const clock = night.adapters.clock as SkipClock;
  let quiet = false;
  const hooks = {
    reached: async (point: string): Promise<void> => {
      if (point !== "round:scouted:1" || quiet) return;
      quiet = true;
      // Over an hour passes with nothing to write but the Sentinel's lines.
      clock.skip(QUIET_MS);
      await delay(300);
    },
  };
  assert.equal(await night.run({ limits: { ...FAST_LIMITS, nightWindowMs: 3 * 60 * 60_000, aliveMs: 50 }, hooks }), "window_closed");

  const lines = night.events();
  const fileOf = (time: string): string => hourFile(new Date(time));
  const startFile = fileOf(String(lines.find(({ event }) => event === "round.start")?.time));
  const scouted = lines.findIndex(({ event, data }) => event === "step.done" && data?.["step"] === "scout");
  const nextWork = lines.findIndex(({ event }, index) => index > scouted && event !== "crew.alive");
  const alive = lines.slice(scouted + 1, nextWork).filter(({ time }) => fileOf(time) !== startFile);
  assert.ok(alive.length >= 2, `at least two crew.alive lines in the quiet stretch, got ${alive.length}`);
  assert.ok(alive.every(({ event, agent }) => event === "crew.alive" && agent === "sentinel"));
  const [first] = alive;
  assert.deepEqual(Object.keys(first?.data ?? {}).slice(0, 3), ["round", "job", "state"]);
  assert.deepEqual([first?.data?.["round"], first?.data?.["job"], first?.data?.["state"]], [1, null, null]);
  assert.equal(first?.data?.["discovered"], 1, "the job counts per state");
  assert.equal(typeof first?.mono_ms, "number");

  const quietFile = fileOf(String(first?.time));
  assert.ok(listLogFiles(night.folders.runs).includes(quietFile), "the quiet hour has a file");
  const inQuietFile = readCompleteLines(night.folders.runs, quietFile).map((text) => JSON.parse(text) as { event: string });
  assert.equal(inQuietFile[0]?.event, "crew.alive", "the quiet hour's file starts with a crew.alive line");
  assert.ok(inQuietFile.slice(0, 2).every(({ event }) => event === "crew.alive"));
});

test("crew.alive names the active job and its state", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const hooks = {
    reached: async (point: string): Promise<void> => {
      if (point === "state:VERIFYING") await delay(200);
    },
  };
  assert.equal(await night.run({ limits: { ...FAST_LIMITS, aliveMs: 50 }, hooks }), "window_closed");
  const during = night.events("crew.alive").filter(({ data }) => data?.["job"] !== null);
  assert.ok(during.length >= 1, "a line while the job runs");
  assert.equal(during.at(-1)?.data?.["job"], night.withStore((store) => store.jobs.all()[0]?.key));
  assert.equal(typeof during.at(-1)?.data?.["state"], "string");
});
