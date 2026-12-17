import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { checkHeartbeat, Heartbeat } from "../../src/process/heartbeat.js";
import { watchKillSwitch } from "../../src/process/kill-switch.js";
import { handleIncident } from "../../src/process/last-resort.js";
import { handleSignals, STOP_SIGNALS } from "../../src/process/signals.js";
import { StopControl } from "../../src/process/stop-control.js";
import { createMask } from "../../src/runlog/mask.js";
import { ManualClock } from "../support/clock.js";
import { tempFolder } from "../support/files.js";
import { waitUntil } from "../support/wait.js";

test("a signal drains first and cancels only when the grace time is over", async () => {
  const stop = new StopControl();
  stop.ask({ reason: "operator_stop", note: "SIGHUP" }, 30);
  assert.equal(stop.drain.aborted, true);
  assert.equal(stop.cancel.aborted, false);
  await waitUntil("the step is cancelled", () => stop.cancel.aborted);
});

test("the kill switch lets the current step finish, and the first reason is kept", async () => {
  const stop = new StopControl();
  stop.ask({ reason: "operator_stop", note: "kill switch" });
  stop.ask({ reason: "window_closed", note: "morning" });
  await delay(10);
  assert.equal(stop.cancel.aborted, false);
  assert.deepEqual(stop.request, { reason: "operator_stop", note: "kill switch" });
});

test("SIGINT, SIGTERM and SIGHUP are all handled", async () => {
  const seen: string[] = [];
  const remove = handleSignals((signal) => seen.push(signal));
  for (const signal of STOP_SIGNALS) {
    process.kill(process.pid, signal);
    await waitUntil(`${signal} arrives`, () => seen.includes(signal));
  }
  remove();
  assert.deepEqual(seen, [...STOP_SIGNALS]);
});

test("the kill switch is noticed when its file appears", async (t) => {
  const file = join(tempFolder(t, "switch"), "STOP");
  let found = 0;
  const end = watchKillSwitch(file, () => (found += 1), 5);
  t.after(end);
  await delay(20);
  assert.equal(found, 0);
  writeFileSync(file, "");
  await waitUntil("the file is noticed", () => found === 1);
});

test("a heartbeat is alive, then stale, and never alive after a reboot", (t) => {
  const file = join(tempFolder(t, "heartbeat"), "heartbeat.json");
  const clock = new ManualClock();
  assert.equal(checkHeartbeat(file, "boot-1", 0, 100), "missing");
  const heartbeat = new Heartbeat(file, { pid: 1, startTime: "1", bootId: "boot-1" }, clock);
  heartbeat.start(60_000);
  heartbeat.stop();
  assert.equal(checkHeartbeat(file, "boot-1", 100, 100), "alive");
  assert.equal(checkHeartbeat(file, "boot-1", 101, 100), "stale");
  assert.equal(checkHeartbeat(file, "boot-2", 50, 100), "stale");
});

test("the last resort does every duty even when one fails, and masks what it writes", (t) => {
  const runsFolder = tempFolder(t, "incident");
  const done: string[] = [];
  handleIncident(new Error("broke with hidden-value"), {
    runsFolder,
    mask: createMask(["hidden-value"]),
    clock: new ManualClock(),
    logIncident: () => {
      done.push("log");
      throw new Error("log is closed");
    },
    writeReport: () => done.push("report"),
  });
  assert.deepEqual(done, ["log", "report"]);
  const folder = join(runsFolder, "2026-12-17");
  const [file] = readdirSync(folder);
  assert.match(file ?? "", /^incident-001200-\d+\.json$/);
  const content = readFileSync(join(folder, file ?? ""), "utf8");
  assert.match(content, /broke with \[masked\]/);
  assert.match(content, /log is closed/);
});
