import assert from "node:assert/strict";
import { test } from "node:test";
import { availableMemoryMib, judgeMachine, parseMemAvailableMib, type MachineFacts } from "../../src/doctor/machine.js";

/** A healthy machine as /proc/meminfo shows it: little memory is free, but most of the page cache can be freed. */
const MEMINFO = [
  "MemTotal:       16303612 kB",
  "MemFree:          462900 kB",
  "MemAvailable:    9633280 kB",
  "Buffers:          512340 kB",
  "Cached:          8655120 kB",
  "SwapCached:            0 kB",
  "",
].join("\n");

test("MemAvailable is read from /proc/meminfo in MiB", () => {
  assert.equal(parseMemAvailableMib(MEMINFO), 9407);
  assert.equal(availableMemoryMib(MEMINFO), 9407);
});

test("missing or garbled MemAvailable gives no number", () => {
  assert.equal(parseMemAvailableMib(""), undefined);
  assert.equal(parseMemAvailableMib(MEMINFO.replace(/^MemAvailable:.*$/m, "")), undefined);
  assert.equal(parseMemAvailableMib("MemAvailable:    lots kB\n"), undefined);
  assert.equal(parseMemAvailableMib("MemAvailable:    9633280 MB\n"), undefined);
  assert.equal(parseMemAvailableMib("NotMemAvailable: 9633280 kB\n"), undefined);
});

test("without MemAvailable the free memory of the system is used", () => {
  const fallback = availableMemoryMib("");
  assert.ok(Number.isInteger(fallback) && fallback >= 0);
});

test("a machine with 100 MiB free but 2 GiB available passes the preflight", () => {
  const busyCache = MEMINFO.replace("MemFree:          462900", "MemFree:          102400").replace("MemAvailable:    9633280", "MemAvailable:    2097152");
  const machine: MachineFacts = { platform: "linux", nodeVersion: "22.18.0", freeDisk: 10_000, availableMemory: availableMemoryMib(busyCache) };
  assert.equal(machine.availableMemory, 2048);
  assert.deepEqual(judgeMachine(machine), []);
  // MemFree alone, as os.freemem() reads it, would have refused this machine.
  assert.match(judgeMachine({ ...machine, availableMemory: 100 }).join(), /only 100 MiB of memory is available, 256 are needed/);
});
