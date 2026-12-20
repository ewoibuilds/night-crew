import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { jobKey } from "../../src/domain/job-key.js";
import { sha256 } from "../../src/util/hash.js";
import { openDatabase, SchemaVersionError } from "../../src/store/database.js";
import { StaleGenerationError } from "../../src/store/jobs.js";
import { MIGRATIONS, SCHEMA, SCHEMA_VERSION } from "../../src/store/schema.js";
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

test("the jobs of one issue are found whatever their file's hash, and no other issue's", (t) => {
  const store = storeWithJob(t);
  const changed = { ...FACTS, fileHash: sha256("changed") };
  const other = { ...FACTS, issueKey: "AZ-2" };
  store.transaction(() => {
    store.jobs.insert(jobKey(changed), changed, "scout", "2026-12-18T00:00:00.000Z");
    store.jobs.insert(jobKey(other), other, "scout", AT);
  });
  assert.deepEqual(store.jobs.ofIssue("AZ-1").map(({ key }) => key), [JOB_KEY, jobKey(changed)]);
  assert.deepEqual(store.jobs.ofIssue("AZ-3"), []);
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

test("a database of schema version 1 is migrated in place and keeps its jobs", (t) => {
  const file = join(tempFolder(t, "schema"), "crew.sqlite");
  const old = new DatabaseSync(file);
  old.exec(SCHEMA);
  old.prepare("INSERT INTO meta (name, value) VALUES ('schema_version', '1')").run();
  const v1 = new CrewStore(old);
  v1.jobs.insert(JOB_KEY, FACTS, "scout", AT);
  old.close();
  const store = CrewStore.open(file);
  t.after(() => store.close());
  assert.equal(store.db.prepare("SELECT value FROM meta WHERE name = 'schema_version'").get()?.["value"], String(SCHEMA_VERSION));
  assert.deepEqual([store.jobs.require(JOB_KEY).state, store.jobs.require(JOB_KEY).plannedRound], ["DISCOVERED", null]);
  store.runs.begin("night-1", 1, AT);
  assert.equal(store.transaction(() => store.rounds.begin("night-1", AT)).number, 1);
  const columns = store.db.prepare("SELECT name FROM pragma_table_info('token_use')").all().map((row) => row["name"]);
  assert.ok(columns.includes("usd_micros"), "the cost estimate has its column after the migration");
  store.transaction(() => store.tokens.add({ runId: "night-1", round: 1, jobKey: JOB_KEY }, { role: "fixer", attemptId: "x", tokens: 5, usdMicros: 7 }, AT));
  assert.deepEqual(store.tokens.ofRound("night-1", 1), { tokens: 5, runs: 1, runsWithoutTokens: 0, usdMicros: 7, runsWithoutUsd: 0 });
});

test("migration 6 keeps every intent and allows an update of a branch", (t) => {
  const file = join(tempFolder(t, "schema"), "crew.sqlite");
  const old = new DatabaseSync(file);
  old.exec(SCHEMA);
  old.prepare("INSERT INTO meta (name, value) VALUES ('schema_version', '1')").run();
  const v1 = new CrewStore(old);
  v1.jobs.insert(JOB_KEY, FACTS, "scout", AT);
  const merge = v1.intents.write({ jobKey: JOB_KEY, kind: "merge", sha: "a".repeat(40), mainSha: "b".repeat(40) }, AT, () => undefined);
  v1.intents.resolve(merge.id, "a".repeat(40), AT, () => undefined);
  assert.throws(() => v1.intents.write({ jobKey: JOB_KEY, kind: "update_branch", sha: "c".repeat(40), mainSha: null }, AT, () => undefined));
  old.close();
  const store = CrewStore.open(file);
  t.after(() => store.close());
  assert.deepEqual(store.intents.find(JOB_KEY, "merge", "a".repeat(40)), { ...merge, result: "a".repeat(40) });
  const update = store.intents.write({ jobKey: JOB_KEY, kind: "update_branch", sha: "c".repeat(40), mainSha: "b".repeat(40) }, AT, () => undefined);
  assert.ok(update.id > merge.id, "ids go on from the old table");
  assert.deepEqual(store.intents.ofJob(JOB_KEY, "update_branch"), [update]);
  assert.deepEqual(store.intents.open(), [update]);
});

test("migration 7 gives a job the time its checks count from, empty for a job saved before", (t) => {
  const file = join(tempFolder(t, "schema"), "crew.sqlite");
  const old = new DatabaseSync(file);
  old.exec(SCHEMA);
  old.prepare("INSERT INTO meta (name, value) VALUES ('schema_version', '1')").run();
  new CrewStore(old).jobs.insert(JOB_KEY, FACTS, "scout", AT);
  old.close();
  const store = CrewStore.open(file);
  t.after(() => store.close());
  const job = store.jobs.require(JOB_KEY);
  assert.equal(job.checksSince, null);
  const checksSince = "2026-12-18T10:00:05.000Z";
  store.transaction(() => store.jobs.apply({ jobKey: JOB_KEY, generation: job.generation, actor: "verifier", reason: "", at: AT, details: { checksSince } }));
  assert.equal(store.jobs.require(JOB_KEY).checksSince, checksSince);
});

test("migration 8 gives a job its kind of change, autonomy mode and hold, empty for a job saved before", (t) => {
  const file = join(tempFolder(t, "schema"), "crew.sqlite");
  const old = new DatabaseSync(file);
  old.exec(SCHEMA);
  old.prepare("INSERT INTO meta (name, value) VALUES ('schema_version', '1')").run();
  new CrewStore(old).jobs.insert(JOB_KEY, FACTS, "scout", AT);
  old.close();
  const store = CrewStore.open(file);
  t.after(() => store.close());
  const job = store.jobs.require(JOB_KEY);
  assert.deepEqual([job.changeKind, job.autonomyMode, job.heldBy], [null, null, null]);
  const details = { changeKind: "other", autonomyMode: "pr-only", heldBy: "policy" } as const;
  store.transaction(() => store.jobs.apply({ jobKey: JOB_KEY, generation: job.generation, actor: "planner", reason: "", at: AT, details }));
  const saved = store.jobs.require(JOB_KEY);
  assert.deepEqual([saved.changeKind, saved.autonomyMode, saved.heldBy], ["other", "pr-only", "policy"]);
  const write = (column: string, value: string) => () => store.db.prepare(`UPDATE jobs SET ${column} = ? WHERE job_key = ?`).run(value, JOB_KEY);
  assert.throws(write("change_kind", "scripts"), /CHECK/);
  assert.throws(write("autonomy_mode", "always"), /CHECK/);
  assert.throws(write("held_by", "model"), /CHECK/);
});

test("migration 11 gives a job the changed lines of its diff, empty for a job saved before", (t) => {
  const file = join(tempFolder(t, "schema"), "crew.sqlite");
  const old = new DatabaseSync(file);
  old.exec(SCHEMA);
  old.prepare("INSERT INTO meta (name, value) VALUES ('schema_version', '1')").run();
  new CrewStore(old).jobs.insert(JOB_KEY, FACTS, "scout", AT);
  old.close();
  const store = CrewStore.open(file);
  t.after(() => store.close());
  const job = store.jobs.require(JOB_KEY);
  assert.equal(job.diffLines, null);
  store.transaction(() => store.jobs.apply({ jobKey: JOB_KEY, generation: job.generation, actor: "verifier", reason: "", at: AT, details: { diffLines: 31 } }));
  assert.equal(store.jobs.require(JOB_KEY).diffLines, 31);
  assert.throws(() => store.db.prepare("UPDATE jobs SET diff_lines = -1 WHERE job_key = ?").run(JOB_KEY), /CHECK/);
});

const tablesOf = (store: CrewStore): unknown[] =>
  store.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('round_rankings', 'base_test_runs', 'slack_message_keys', 'service_outages', 'merge_holds') ORDER BY name",
    )
    .all()
    .map((row) => row["name"]);

const NEW_TABLES = ["base_test_runs", "merge_holds", "round_rankings", "service_outages", "slack_message_keys"];

test("a database of schema version 11 reaches version 16 in one start, with the rankings, the base's test runs, the Slack keys, the outages, their reset time and the merge holds", (t) => {
  assert.equal(SCHEMA_VERSION, 16);
  const file = join(tempFolder(t, "schema"), "crew.sqlite");
  const old = new DatabaseSync(file);
  old.exec(SCHEMA);
  for (let version = 2; version <= 11; version += 1) old.exec(MIGRATIONS[version] ?? "");
  old.prepare("INSERT INTO meta (name, value) VALUES ('schema_version', '11')").run();
  new CrewStore(old).jobs.insert(JOB_KEY, FACTS, "scout", AT);
  old.close();
  const store = CrewStore.open(file);
  t.after(() => store.close());
  assert.equal(store.db.prepare("SELECT value FROM meta WHERE name = 'schema_version'").get()?.["value"], "16");
  assert.deepEqual(tablesOf(store), NEW_TABLES);
  assert.equal(store.jobs.require(JOB_KEY).state, "DISCOVERED");
  const columns = store.db.prepare("SELECT name FROM pragma_table_info('service_outages')").all().map((row) => row["name"]);
  assert.ok(columns.includes("resume_at"), "migration 16 adds the reset time");
});

test("a new state folder starts on schema version 16, with the rankings, the base's test runs, the Slack keys, the outages and the merge holds", (t) => {
  const store = CrewStore.open(join(tempFolder(t, "schema"), "crew.sqlite"));
  t.after(() => store.close());
  assert.equal(store.db.prepare("SELECT value FROM meta WHERE name = 'schema_version'").get()?.["value"], "16");
  assert.deepEqual(tablesOf(store), NEW_TABLES);
});

test("a service outage lasts per service until it ends, counts its probes and names the job that found it", (t) => {
  const store = CrewStore.open(join(tempFolder(t, "schema"), "crew.sqlite"));
  t.after(() => store.close());
  store.runs.begin("night-1", 1, AT);
  assert.ok(store.serviceOutages.begin("night-1", "SonarQube", AT, JOB_KEY) !== undefined);
  assert.equal(store.serviceOutages.begin("night-1", "SonarQube", AT, null), undefined, "one at a time per service");
  store.serviceOutages.noteProbe("night-1", "SonarQube");
  assert.equal(store.serviceOutages.current("night-1", "GitHub"), undefined);
  const ended = store.serviceOutages.end("night-1", "SonarQube", "2026-12-17T00:20:00.000Z");
  assert.deepEqual([ended?.probes, ended?.jobKey, ended?.endedAt], [1, JOB_KEY, "2026-12-17T00:20:00.000Z"]);
  assert.equal(store.serviceOutages.current("night-1"), undefined);
  assert.throws(() => store.db.prepare("INSERT INTO service_outages (run_id, service, started_at) VALUES ('night-1', 'Slack', ?)").run(AT), /CHECK/);
});

test("rounds count up within a night, and the jobs of a round are counted by state", (t) => {
  const store = storeWithJob(t);
  store.runs.begin("night-1", 1, AT);
  const job = store.jobs.require(JOB_KEY);
  store.transaction(() => {
    store.rounds.begin("night-1", AT);
    store.rounds.end("night-1", 1, AT, "2026-12-17T00:42:00.000Z");
    store.rounds.begin("night-1", AT);
    const details = { plannedRun: "night-1", plannedRound: 2 };
    store.jobs.apply({ jobKey: JOB_KEY, generation: job.generation, to: "PLANNED", actor: "planner", reason: "", at: AT, details });
  });
  assert.deepEqual(store.rounds.latest("night-1"), { runId: "night-1", number: 2, startedAt: AT, endedAt: null, nextAt: null });
  assert.deepEqual(store.rounds.jobCounts("night-1", 2), { PLANNED: 1 });
  assert.deepEqual(store.rounds.jobCounts("night-1", 1), {});
});

test("the night's limits are counted from rows, with the time each was used up", (t) => {
  const store = storeWithJob(t);
  store.runs.begin("night-1", 1, AT);
  const at = (minute: number): string => `2026-12-17T00:${String(minute).padStart(2, "0")}:00.000Z`;
  for (const [minute, kind, sha] of [[10, "open_pr", "a"], [20, "merge", "a"], [30, "open_pr", "b"]] as const) {
    store.intents.write({ jobKey: JOB_KEY, kind, sha, mainSha: null }, at(minute), () => undefined);
  }
  assert.equal(store.counts.count("pullRequests", at(0)), 2);
  assert.equal(store.counts.count("pullRequests", at(15)), 1);
  assert.equal(store.counts.reachedAt("pullRequests", at(0), 2), at(30));
  assert.equal(store.counts.reachedAt("merges", at(0), 2), undefined);
  store.transaction(() => store.tokens.add({ runId: "night-1", round: 1, jobKey: JOB_KEY }, { role: "fixer", attemptId: "x", tokens: null, usdMicros: null }, AT));
  assert.deepEqual(store.tokens.ofRound("night-1", 1), { tokens: 0, runs: 1, runsWithoutTokens: 1, usdMicros: 0, runsWithoutUsd: 1 });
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
  store.commands.cleared(id, AT);
  assert.deepEqual(store.commands.attemptsToClear(), []);
});

test("the same step keeps its message, and the next step gets the next number", (t) => {
  const store = storeWithJob(t);
  const first = store.deliveries.ensure(JOB_KEY, "lease", "planner", AT);
  assert.deepEqual(store.deliveries.ensure(JOB_KEY, "lease", "planner", AT), first);
  store.deliveries.finish(JOB_KEY, AT);
  const second = store.deliveries.ensure(JOB_KEY, "worktree", "supervisor", AT);
  assert.equal(second.sequence, first.sequence + 1);
  assert.deepEqual(store.deliveries.toAcknowledge().map((delivery) => delivery.id), [first.id]);
});

test("a job keeps only its latest checkpoint", (t) => {
  const store = storeWithJob(t);
  const base = { jobKey: JOB_KEY, workflowHash: "hash" };
  store.checkpoints.save({ ...base, step: "begin_attempt", nextStep: "fix", body: "1" });
  store.checkpoints.save({ ...base, step: "fix", nextStep: "fingerprint", body: "2" });
  assert.equal(store.checkpoints.latest(JOB_KEY)?.step, "fix");
  store.checkpoints.clear(JOB_KEY);
  assert.equal(store.checkpoints.latest(JOB_KEY), undefined);
});

test("a run is resumed until it ends for the night", (t) => {
  const store = storeWithJob(t);
  const first = store.runs.begin("night-1", 1, AT);
  store.runs.end(first, "stalled", AT);
  assert.equal(store.runs.unfinished(), "night-1");
  const second = store.runs.begin("night-1", 2, AT);
  store.runs.countCheckpoint(second.id);
  assert.deepEqual(store.runs.recent(2).map((start) => start.checkpoints), [1, 0]);
  store.runs.end(second, "window_closed", AT);
  assert.equal(store.runs.unfinished(), undefined);
});

test("a stop that needs a person finishes the night; a hang-up, a stall, a failed preflight or no recorded stop does not", (t) => {
  const store = storeWithJob(t);
  for (const reason of ["window_closed", "operator_stop", "crash_loop", "fatal", "circuit_open"] as const) {
    store.runs.end(store.runs.begin(`night-${reason}`, 1, AT), reason, AT);
    assert.equal(store.runs.unfinished(), undefined, reason);
  }
  for (const reason of ["hangup", "stalled", "preflight_failed"] as const) {
    store.runs.end(store.runs.begin("night-open", 1, AT), reason, AT);
    assert.equal(store.runs.unfinished(), "night-open", reason);
  }
  store.runs.begin("night-open", 2, AT);
  assert.equal(store.runs.unfinished(), "night-open", "no stop recorded");
});

const HOUR = 60 * 60_000;
const later = (hours: number): Date => new Date(Date.parse(AT) + hours * HOUR);

test("a start continues an open night within its window, with the window it already had", (t) => {
  const store = storeWithJob(t);
  store.runs.end(store.runs.begin("night-1", 1, AT), "stalled", later(1).toISOString());
  assert.deepEqual(store.runs.chooseNight(later(2), 8 * HOUR), { continued: "night-1", closed: undefined });
  store.runs.begin("night-1", 2, later(2).toISOString());
  assert.equal(store.runs.startedAt("night-1"), AT, "the window still counts from the night's first start");
});

test("an open night whose window has passed is closed as window_closed and never continued", (t) => {
  const store = storeWithJob(t);
  store.runs.begin("night-1", 1, AT);
  const windowEnd = later(8).toISOString();
  assert.deepEqual(store.runs.chooseNight(later(9), 8 * HOUR), { continued: undefined, closed: { runId: "night-1", reason: "window_closed", windowEnd } });
  assert.equal(store.runs.unfinished(), undefined);
  assert.equal(store.runs.lastStart("night-1")?.endedAt, null, "the crashed start keeps its record");
  assert.deepEqual(store.runs.chooseNight(later(9), 8 * HOUR), { continued: undefined, closed: undefined });
});

test("a night an older crew left open after a stop that needs a person is closed at that stop", (t) => {
  const store = storeWithJob(t);
  const stoppedAt = later(1).toISOString();
  store.runs.begin("night-1", 1, AT);
  // As an older crew wrote it: the stop is recorded, and the run stays open.
  store.db.prepare("UPDATE starts SET ended_at = ?, stop_reason = 'circuit_open'").run(stoppedAt);
  assert.deepEqual(store.runs.chooseNight(later(2), 8 * HOUR), {
    continued: undefined,
    closed: { runId: "night-1", reason: "circuit_open", windowEnd: later(8).toISOString() },
  });
  assert.equal(store.db.prepare("SELECT finished_at FROM runs").get()?.["finished_at"], stoppedAt);
});
