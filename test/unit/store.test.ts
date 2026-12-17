import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { openDatabase, SchemaVersionError } from "../../src/store/database.js";
import { StaleGenerationError } from "../../src/store/jobs.js";
import { CrewStore } from "../../src/store/store.js";
import { tempFolder } from "../support/files.js";
import { AT, FACTS, JOB_KEY, storeWithJob } from "../support/store.js";

const change = { jobKey: JOB_KEY, actor: "planner", reason: "test", at: AT } as const;

test("the database uses WAL and full synchronous writes", (t) => {
  const { db } = storeWithJob(t);
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.["journal_mode"], "wal");
  assert.equal(db.prepare("PRAGMA synchronous").get()?.["synchronous"], 2);
});

test("finding the same issue twice keeps one job", (t) => {
  const store = storeWithJob(t);
  assert.equal(store.transaction(() => store.jobs.insert(JOB_KEY, FACTS, "scout", AT)), false);
  assert.equal(store.jobs.all().length, 1);
});

test("a write with an old generation is refused", (t) => {
  const store = storeWithJob(t);
  const planned = store.transaction(() => store.jobs.apply({ ...change, generation: 1, to: "PLANNED" }));
  assert.equal(planned.generation, 2);
  assert.throws(
    () => store.transaction(() => store.jobs.apply({ ...change, generation: 1, to: "LEASED" })),
    StaleGenerationError,
  );
  assert.equal(store.jobs.require(JOB_KEY).state, "PLANNED");
});

test("every transition records the previous state, the actor and the generation", (t) => {
  const store = storeWithJob(t);
  store.transaction(() => store.jobs.apply({ ...change, generation: 1, to: "PLANNED", reason: "low risk" }));
  const rows = store.db.prepare("SELECT from_state, to_state, actor, generation, reason FROM transitions ORDER BY id").all();
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      { from_state: null, to_state: "DISCOVERED", actor: "scout", generation: 1, reason: "issue found" },
      { from_state: "DISCOVERED", to_state: "PLANNED", actor: "planner", generation: 2, reason: "low risk" },
    ],
  );
});

test("a failed transaction leaves no event behind", (t) => {
  const store = storeWithJob(t);
  assert.throws(() =>
    store.transaction(() => {
      store.outbox.add({ time: AT, monoMs: 1, runId: "run", agent: "scout", event: "job.state", result: "PLANNED" });
      throw new Error("stop");
    }),
  );
  assert.deepEqual(store.outbox.pending(), []);
});

test("a newer schema version is refused with a clear message", (t) => {
  const file = join(tempFolder(t, "schema"), "crew.sqlite");
  const db = openDatabase(file);
  db.prepare("UPDATE meta SET value = '99' WHERE name = 'schema_version'").run();
  db.close();
  assert.throws(() => CrewStore.open(file), (error: unknown) => {
    assert.ok(error instanceof SchemaVersionError);
    assert.match(error.message, /schema version 99.*Update Night Crew/);
    return true;
  });
});

test("an intent stays open until its result is saved", (t) => {
  const store = storeWithJob(t);
  const intent = store.intents.write({ jobKey: JOB_KEY, kind: "push", sha: "abc", mainSha: null }, AT, () => undefined);
  assert.deepEqual(store.intents.open().map((item) => item.kind), ["push"]);
  assert.throws(() =>
    store.intents.write({ jobKey: JOB_KEY, kind: "push", sha: "abc", mainSha: null }, AT, () => undefined),
  );
  store.intents.resolve(intent.id, "pushed", AT, () => undefined);
  assert.deepEqual(store.intents.open(), []);
  assert.equal(store.intents.find(JOB_KEY, "push", "abc")?.result, "pushed");
});

test("a command row exists before its process does, until the attempt is cleared", (t) => {
  const store = storeWithJob(t);
  const id = createAttemptId();
  store.attempts.add({ id, jobKey: JOB_KEY, number: 1, worktree: `/w/${id}`, baseSha: "main" }, AT);
  const command = store.commands.begin({ attemptId: id, role: "fixer", step: "fix", at: AT });
  assert.deepEqual(store.commands.attemptsToClear(), [id]);
  store.commands.started(command, { pid: 10, startTime: "99", bootId: "boot" });
  assert.equal(store.commands.hasRun(id, "fixer"), true);
  assert.equal(store.commands.hasRun(id, "breaker"), false);
  store.commands.cleared(id, AT);
  assert.deepEqual(store.commands.attemptsToClear(), []);
});

test("the same step keeps its message, and the next step gets the next number", (t) => {
  const store = storeWithJob(t);
  const first = store.deliveries.ensure(JOB_KEY, "lease", "planner", AT);
  assert.deepEqual(store.deliveries.ensure(JOB_KEY, "lease", "planner", AT), first);
  store.deliveries.finish(first.id, AT);
  const second = store.deliveries.ensure(JOB_KEY, "worktree", "supervisor", AT);
  assert.equal(second.sequence, first.sequence + 1);
  assert.deepEqual(store.deliveries.toAcknowledge().map((delivery) => delivery.id), [first.id]);
});

test("the latest checkpoint wins, and the one after an earlier step stays available", (t) => {
  const store = storeWithJob(t);
  const base = { jobKey: JOB_KEY, workflowHash: "hash" };
  store.checkpoints.save({ ...base, step: "begin_attempt", nextStep: "fix", body: "1" });
  store.checkpoints.save({ ...base, step: "fix", nextStep: "fingerprint", body: "2" });
  assert.equal(store.checkpoints.latest(JOB_KEY)?.step, "fix");
  store.checkpoints.save({ ...base, step: "begin_attempt", nextStep: "fix", body: "3" });
  assert.equal(store.checkpoints.latest(JOB_KEY)?.body, "3");
  assert.equal(store.checkpoints.after(JOB_KEY, "fix")?.body, "2");
});

test("a run is resumed until it ends for the night", (t) => {
  const store = storeWithJob(t);
  const first = store.runs.begin("night-1", 1, AT);
  store.runs.end(first, "operator_stop", AT);
  assert.equal(store.runs.unfinished(), "night-1");
  const second = store.runs.begin("night-1", 2, AT);
  store.runs.countCheckpoint(second.id);
  assert.deepEqual(store.runs.recent(2).map((start) => start.checkpoints), [1, 0]);
  store.runs.end(second, "completed", AT);
  assert.equal(store.runs.unfinished(), undefined);
});
