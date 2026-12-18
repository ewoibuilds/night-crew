import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FIRST_HASH, hashLine } from "../../src/runlog/chain.js";
import { Journal } from "../../src/runlog/journal.js";
import { readEvents } from "../../src/runlog/log-files.js";
import { readManifest } from "../../src/runlog/manifest.js";
import { createMask } from "../../src/runlog/mask.js";
import { verifyLog } from "../../src/runlog/verify.js";
import { LogDamagedError, RunLog } from "../../src/runlog/writer.js";
import type { CrewEvent } from "../../src/store/outbox.js";
import { ManualClock } from "../support/clock.js";
import { readLines, tempFolder } from "../support/files.js";
import { openStore } from "../support/store.js";

const HOUR = 60 * 60 * 1000;
const FIRST_FILE = "2026-12-17/00.jsonl";
const SECOND_FILE = "2026-12-17/01.jsonl";

const event = (result: string): CrewEvent => ({
  time: "2026-12-17T00:12:00.000Z",
  monoMs: 5,
  runId: "night-1",
  agent: "supervisor",
  event: "test",
  result,
});

function openLog(t: TestContext) {
  const root = join(tempFolder(t, "log"), "runs");
  const clock = new ManualClock();
  const open = (): RunLog => new RunLog(root, createMask(["hidden-value"]), clock);
  return { root, clock, open, log: open() };
}

test("each line holds the hash of the one before it, also across hours and restarts", (t) => {
  const { root, clock, open, log } = openLog(t);
  log.append(event("one"));
  log.append(event("two"));
  clock.advance(HOUR);
  log.append(event("three"));
  log.close();
  const reopened = open();
  reopened.append(event("four"));
  reopened.close();

  const lines = [...readLines(join(root, FIRST_FILE)), ...readLines(join(root, SECOND_FILE))];
  const previous = lines.map((line) => (JSON.parse(line) as { prev_hash: string }).prev_hash);
  assert.deepEqual(previous, [FIRST_HASH, ...lines.slice(0, -1).map(hashLine)]);
  assert.deepEqual(verifyLog(root).problems, []);
  assert.deepEqual(Object.keys(readManifest(root)), [FIRST_FILE, SECOND_FILE]);
});

/** Removes the last complete line of a file. The chain of the lines before it stays whole. */
function cutLastLine(path: string): void {
  const lines = readFileSync(path, "utf8").split("\n").slice(0, -1);
  writeFileSync(path, `${lines.slice(0, -1).join("\n")}\n`);
}

test("a cut tail of the newest file is caught once the log is closed", (t) => {
  const { root, clock, open, log } = openLog(t);
  log.append(event("one"));
  clock.advance(HOUR);
  log.append(event("two"));
  log.append(event("three"));
  log.close();
  assert.deepEqual(verifyLog(root).notes, []);

  cutLastLine(join(root, SECOND_FILE));
  const check = verifyLog(root);
  assert.deepEqual(check.problems, [`${SECOND_FILE}: differs from the manifest`]);
  assert.throws(open, LogDamagedError);
});

test("a log that was not closed has an unpinned newest file, which is a note and not a broken chain", (t) => {
  const { root, clock, log } = openLog(t);
  log.append(event("one"));
  clock.advance(HOUR);
  log.append(event("two"));
  log.flush();

  const check = verifyLog(root);
  assert.deepEqual(check.problems, []);
  assert.equal(check.notes.length, 1);
  assert.match(check.notes[0] ?? "", /^2026-12-17\/01\.jsonl, the newest file, is not pinned: the log was not closed \(a crash/);
  assert.deepEqual(Object.keys(readManifest(root)), [FIRST_FILE]);
});

test("a closed log that is opened and written again still verifies, and is pinned again at close", (t) => {
  const { root, open, log } = openLog(t);
  log.append(event("one"));
  log.close();
  const reopened = open();
  reopened.append(event("two"));
  reopened.flush();
  assert.deepEqual(verifyLog(root).problems, [], "the reopened file is unpinned while it is written");
  assert.equal(verifyLog(root).notes.length, 1);
  reopened.close();
  const check = verifyLog(root);
  assert.deepEqual([check.problems, check.notes, check.lines], [[], [], 2]);
  assert.deepEqual(Object.keys(readManifest(root)), [FIRST_FILE]);
});

test("a secret never reaches the file", (t) => {
  const { root, log } = openLog(t);
  log.append({ ...event("uses hidden-value"), data: { note: "hidden-value" } });
  log.close();
  const content = readFileSync(join(root, FIRST_FILE), "utf8");
  assert.ok(!content.includes("hidden-value"));
});

test("a torn last line is cut, and the log goes on", (t) => {
  const { root, open, log } = openLog(t);
  log.append(event("one"));
  log.close();
  appendFileSync(join(root, FIRST_FILE), '{"time":"2026');
  assert.match(verifyLog(root).problems.join(), /incomplete/);

  const reopened = open();
  assert.deepEqual(reopened.repair, { file: FIRST_FILE, bytesCut: 13 });
  reopened.append(event("two"));
  reopened.close();
  assert.deepEqual(verifyLog(root).problems, []);
  assert.deepEqual(readEvents(root).map((line) => line.result), ["one", "two"]);
});

test("a changed or removed line breaks the chain and stops the log from opening", (t) => {
  const { root, open, log } = openLog(t);
  for (const result of ["one", "two", "three"]) log.append(event(result));
  log.close();
  const file = join(root, FIRST_FILE);
  const original = readFileSync(file, "utf8");

  writeFileSync(file, original.replace('"two"', '"2"'));
  assert.match(verifyLog(root).problems.join(), /00\.jsonl:3: the hash chain is broken/);
  assert.throws(open, LogDamagedError);

  writeFileSync(file, original.split("\n").filter((line) => !line.includes('"two"')).join("\n"));
  assert.match(verifyLog(root).problems.join(), /00\.jsonl:2: the hash chain is broken/);
});

test("a closed file that changed or disappeared no longer fits the manifest", (t) => {
  const { root, clock, log } = openLog(t);
  log.append(event("one"));
  clock.advance(HOUR);
  log.append(event("two"));
  log.close();
  appendFileSync(join(root, FIRST_FILE), "\n");
  assert.match(verifyLog(root).problems.join(), /differs from the manifest/);
  rmSync(join(root, FIRST_FILE));
  assert.match(verifyLog(root).problems.join(), /named in the manifest but missing/);
});

test("a wall clock that steps back keeps writing to the newest file", (t) => {
  const { root, clock, log } = openLog(t);
  clock.advance(HOUR);
  log.append(event("one"));
  clock.advance(-HOUR);
  log.append(event("two"));
  log.close();
  assert.equal(existsSync(join(root, FIRST_FILE)), false);
  assert.equal(readLines(join(root, SECOND_FILE)).length, 2);
});

test("after a crash, missing lines are written once and existing ones are not repeated", (t) => {
  const { root, clock, open, log } = openLog(t);
  const store = openStore(t);
  const journal = new Journal(store.outbox, log, clock, "night-1");
  const save = (result: string): void => store.transaction(() => journal.save({ agent: "fixer", event: "test", result }));
  save("written but not marked");
  const [first] = store.outbox.pending();
  assert.ok(first);
  log.append(first.event, first.id);
  log.close();
  save("never written");

  const restarted = new Journal(store.outbox, open(), clock, "night-1");
  assert.equal(restarted.catchUp(), 1);
  assert.equal(restarted.catchUp(), 0);
  assert.deepEqual(readEvents(root).map((line) => line.result), ["written but not marked", "never written"]);
  assert.deepEqual(store.outbox.pending(), []);
});
