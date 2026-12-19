import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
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

/** What the last resort says on the terminal, with the current folder at `cwd`. */
function terminalLine(t: TestContext, runsFolder: string, cwd: string): string {
  const written: string[] = [];
  t.mock.method(process, "cwd", () => cwd);
  const write = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => written.push(String(chunk)) > 0);
  try {
    handleIncident(new Error("broke"), { runsFolder, mask: createMask(), clock: new ManualClock(), logIncident: () => undefined, writeReport: () => undefined });
  } finally {
    write.mock.restore();
  }
  return written.join("");
}

test("the terminal names the real incident file, the dry-run folder included", (t) => {
  const root = tempFolder(t, "cwd");
  const line = terminalLine(t, join(root, "runs", "dry-run"), root);
  const match = /^Night Crew stopped on an unexpected error\. See (runs\/dry-run\/2026-12-17\/incident-001200-\d+\.json)\n$/u.exec(line);
  assert.ok(match !== null, line);
  assert.ok(existsSync(join(root, match[1] ?? "")), "the named file exists");
});

test("an incident file outside the current folder is named by its absolute path", (t) => {
  const runsFolder = join(tempFolder(t, "elsewhere"), "runs");
  const line = terminalLine(t, runsFolder, tempFolder(t, "cwd"));
  const named = /See (.+)\n$/u.exec(line)?.[1] ?? "";
  assert.ok(named.startsWith(`${runsFolder}/2026-12-17/incident-`), line);
  assert.ok(existsSync(named), "the named file exists");
});
