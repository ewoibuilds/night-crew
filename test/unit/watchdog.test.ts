import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RESTART_GRACE_MS, runWatchdog, type WatchdogMode, type WatchdogOptions } from "../../src/agents/watchdog.js";
import { stateFiles } from "../../src/crew.js";
import type { StopReason } from "../../src/domain/stop-reasons.js";
import type { Beat } from "../../src/process/heartbeat.js";
import { InstanceLock } from "../../src/process/lock.js";
import { nightToResume } from "../../src/process/night-open.js";
import { readEvents } from "../../src/runlog/log-files.js";
import { createMask } from "../../src/runlog/mask.js";
import { RunLog } from "../../src/runlog/writer.js";
import { CrewStore } from "../../src/store/store.js";
import { writeFileAtomic } from "../../src/util/atomic-file.js";
import { FakeSlack } from "../fakes/slack-server.js";
import { ManualClock } from "../support/clock.js";
import { FakeProcesses } from "../support/fake-processes.js";
import { tempFolder } from "../support/files.js";
import { TestNight } from "../support/night.js";

const BOOT = "boot-1";
const CREW = { pid: 700, startTime: "start-700", bootId: BOOT };
const HEARTBEAT_MS = 5_000;
const STALE_MS = 60_000;
const DATE = "2026-12-17";

function setUp(t: TestContext) {
  const root = tempFolder(t, "watchdog");
  const clock = new ManualClock();
  const processes = new FakeProcesses([{ pid: CREW.pid, startTime: CREW.startTime }]);
  const journal: string[] = [];
  const files = {
    heartbeat: join(root, "state", "heartbeat.json"),
    lock: join(root, "state", "lock.sqlite"),
    spell: join(root, "state", "watchdog.json"),
    runsFolder: join(root, "runs"),
  };
  const options: WatchdogOptions = {
    files,
    clock,
    bootId: BOOT,
    table: processes.table,
    self: { pid: 500, startTime: "start-500", bootId: BOOT },
    kill: (pid) => processes.signal(pid, "SIGKILL"),
    mask: createMask([]),
    heartbeatMs: HEARTBEAT_MS,
    journal: (line) => journal.push(line),
  };
  const beat = (process: Omit<Beat, "time" | "monoMs"> = CREW): void =>
    writeFileAtomic(files.heartbeat, `${JSON.stringify({ ...process, time: clock.now().toISOString(), monoMs: clock.monoMs() })}\n`);
  /** A crew that wrote a few lines and then went silent, without closing its log. */
  const crewLog = (last?: { event: string; result: string }, after: readonly { event: string; result: string }[] = []): void => {
    const log = new RunLog(files.runsFolder, createMask([]), clock);
    const line = (event: string, result: string) => ({ time: clock.now().toISOString(), monoMs: clock.monoMs(), runId: "night-1", agent: "supervisor" as const, event, result });
    log.append(line("crew.start", "new run"));
    log.append(line("round.start", "round 1"));
    if (last !== undefined) log.append(line(last.event, last.result));
    for (const { event, result } of after) log.append(line(event, result));
    log.flush();
  };
  const watch = (mode: WatchdogMode = "timer") => runWatchdog(options, mode);
  const incidents = (): string[] =>
    existsSync(join(files.runsFolder, DATE)) ? readdirSync(join(files.runsFolder, DATE)).filter((name) => name.startsWith("incident-")) : [];
  return { files, clock, processes, journal, beat, crewLog, watch, incidents };
}

test("a stale heartbeat kills the proven crew once, and waits for the restart", async (t) => {
  const { clock, processes, beat, crewLog, watch, incidents } = setUp(t);
  crewLog();
  beat();
  clock.advance(10_000);
  assert.equal((await watch()).action, "none");
  clock.advance(STALE_MS);

  const first = await watch();
  assert.deepEqual([first.health, first.action, first.exitCode], ["stale", "killed", 0]);
  assert.deepEqual(processes.signals, ["SIGKILL 700"]);
  clock.advance(60_000);
  const second = await watch();
  assert.deepEqual([second.action, second.exitCode], ["waiting", 0]);
  assert.deepEqual(processes.signals, ["SIGKILL 700"], "never a second kill in one spell");
  assert.deepEqual(incidents(), []);
});

test("still stale after the one restart: no second kill, and the crew-down record is written once", async (t) => {
  const { files, clock, processes, journal, beat, crewLog, watch, incidents } = setUp(t);
  crewLog();
  beat();
  clock.advance(STALE_MS);
  assert.equal((await watch()).action, "killed");
  // systemd brought a new process up, but it hangs before its first beat.
  processes.replace({ pid: 701, startTime: "start-701" });
  clock.advance(RESTART_GRACE_MS);

  const down = await watch();
  assert.deepEqual([down.action, down.exitCode], ["crew_down", 1]);
  assert.deepEqual(processes.signals, ["SIGKILL 700"]);
  assert.match(journal.at(-1) ?? "", /^CRITICAL Night Crew is down: no heartbeat since .*Incident: runs\/2026-12-17\/incident-/);
  const [incident] = incidents();
  assert.ok(incident !== undefined);
  const facts = JSON.parse(readFileSync(join(files.runsFolder, DATE, incident), "utf8")) as Record<string, unknown>;
  assert.equal(facts["kind"], "crew_down");
  assert.match(String(facts["log"]), /^written to the run log of night-1/);
  const last = readEvents(files.runsFolder).at(-1);
  assert.deepEqual([last?.event, last?.agent, last?.critical, last?.run_id], ["crew.down", "watchdog", true, "night-1"]);
  assert.match(readFileSync(join(files.runsFolder, DATE, "morning-report-night-1.md"), "utf8"), /the Watchdog found the crew down/);
  assert.match(readFileSync(join(files.runsFolder, DATE, "morning-report-night-1.html"), "utf8"), /the Watchdog found the crew down/);

  const again = await watch();
  assert.deepEqual([again.action, again.exitCode], ["already_down", 1]);
  assert.equal(incidents().length, 1);
  assert.equal(readEvents(files.runsFolder).filter(({ event }) => event === "crew.down").length, 1);
});

test("a heartbeat that comes back ends the spell, so the next silence may restart once more", async (t) => {
  const { files, clock, processes, beat, crewLog, watch } = setUp(t);
  crewLog();
  beat();
  clock.advance(STALE_MS);
  assert.equal((await watch()).action, "killed");
  processes.replace({ pid: 701, startTime: "start-701" });
  beat({ pid: 701, startTime: "start-701", bootId: BOOT });
  assert.equal((await watch()).action, "none");
  assert.equal(existsSync(files.spell), false);

  clock.advance(STALE_MS);
  assert.equal((await watch()).action, "killed");
  assert.deepEqual(processes.signals, ["SIGKILL 700", "SIGKILL 701"]);
});

test("a process that cannot be proven to be the heartbeat's own is never killed", async (t) => {
  const { clock, processes, beat, watch } = setUp(t);
  beat();
  processes.replace({ pid: CREW.pid, startTime: "a-reused-pid" });
  clock.advance(STALE_MS);
  const outcome = await watch();
  assert.deepEqual([outcome.action, outcome.exitCode], ["waiting", 0]);
  beat({ ...CREW, bootId: "an-earlier-boot" });
  processes.replace({ pid: CREW.pid, startTime: CREW.startTime });
  clock.advance(STALE_MS);
  assert.equal((await watch()).action, "waiting");
  assert.deepEqual(processes.signals, []);
});

test("--down never kills, and writes the journal line, the incident, the crew.down line and the report", async (t) => {
  const { files, clock, processes, journal, beat, crewLog, watch, incidents } = setUp(t);
  crewLog();
  beat();
  clock.advance(STALE_MS);

  const down = await watch("down");
  assert.deepEqual([down.action, down.exitCode], ["crew_down", 0]);
  assert.deepEqual(processes.signals, [], "the heartbeat's process is alive, and still not killed");
  assert.match(journal.at(-1) ?? "", /^CRITICAL Night Crew is down: the crew unit failed and systemd will not restart it/);
  assert.match(journal.at(-1) ?? "", /Slack: not saved, there is no crew database\.$/);
  assert.equal(incidents().length, 1);
  assert.equal(readEvents(files.runsFolder).at(-1)?.event, "crew.down");
  assert.ok(existsSync(join(files.runsFolder, DATE, "morning-report-night-1.md")));
  assert.ok(existsSync(join(files.runsFolder, DATE, "morning-report-night-1.html")));

  const again = await watch("down");
  assert.equal(again.action, "already_down");
  assert.equal(incidents().length, 1, "one record per spell");
  assert.equal((await watch()).action, "already_down", "the timer does not write it a second time either");
});

/** A Watchdog beside a test night that has run once, with the night's own clock and Slack. */
async function besideNight(t: TestContext, mode: "ok" | "fail") {
  const night = TestNight.with(t, { 1: {} });
  assert.equal(await night.run(), "window_closed");
  const slack = await FakeSlack.start(t, mode);
  const journal: string[] = [];
  const state = stateFiles(night.folders.state);
  const options: WatchdogOptions = {
    files: { heartbeat: state.heartbeat, lock: state.lock, spell: join(night.folders.state, "watchdog.json"), runsFolder: night.folders.runs, database: state.database },
    clock: night.adapters.clock,
    bootId: BOOT,
    table: new FakeProcesses([]).table,
    self: { pid: 500, startTime: "start-500", bootId: BOOT },
    kill: () => assert.fail("--down never kills"),
    mask: createMask([]),
    heartbeatMs: HEARTBEAT_MS,
    journal: (line) => journal.push(line),
    slack: { webhooks: slack.webhooks(), allowPlainHttp: true, timeoutMs: 500 },
  };
  const downs = (): number => slack.received().filter(({ body }) => body.text.startsWith("<!here> :rotating_light: Ewoibuilds Night Crew is down: ")).length;
  return { night, slack, journal, options, downs };
}

test("--down sends crew down to the critical route itself, once per spell", async (t) => {
  const { night, slack, journal, options, downs } = await besideNight(t, "ok");
  assert.equal((await runWatchdog(options, "down")).action, "crew_down");
  assert.match(journal.at(-1) ?? "", /Slack: sent to critical\.$/);
  assert.equal(downs(), 1);
  assert.deepEqual(slack.received().map(({ route }) => route), ["critical"]);
  assert.equal((await runWatchdog(options, "down")).action, "already_down");
  await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } });
  assert.equal(downs(), 1, "the next crew start does not send it again");
});

test("when Slack is down, the Watchdog tries twice and the next crew start sends crew down exactly once", async (t) => {
  const { night, slack, journal, options, downs } = await besideNight(t, "fail");
  assert.equal((await runWatchdog(options, "down")).action, "crew_down");
  assert.match(journal.at(-1) ?? "", /Slack: not sent \(.*answered 500.*\), so the next crew start sends it\.$/);
  assert.ok(!(journal.at(-1) ?? "").includes("/services/"), "the webhook is never in the journal");
  assert.equal(slack.http.requests.length, 2, "one send and one retry");
  assert.equal(downs(), 0);
  slack.mode = "ok";
  await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } });
  assert.equal(downs(), 1);
  await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } });
  assert.equal(downs(), 1, "and never twice");
});

test("--down with the lock held writes no log line, and says so", async (t) => {
  const { files, clock, processes, beat, crewLog, watch, incidents } = setUp(t);
  crewLog();
  beat();
  clock.advance(STALE_MS);
  processes.replace({ pid: 600, startTime: "start-600" });
  const holder = InstanceLock.acquire(files.lock, { pid: 600, startTime: "start-600", bootId: BOOT }, processes.table, clock.now().toISOString());
  const down = await watch("down").finally(() => holder.release());
  assert.equal(down.action, "crew_down");
  assert.match(down.lines.join(), /Log line: not written: Night Crew is already running as process 600/);
  assert.equal(incidents().length, 1);
  assert.equal(readEvents(files.runsFolder).some(({ event }) => event === "crew.down"), false);
});

for (const reason of ["fatal", "crash_loop", "circuit_open"]) {
  test(`--down writes nothing when the crew closed the night itself with ${reason}`, async (t) => {
    const { files, clock, beat, crewLog, watch, incidents, journal } = setUp(t);
    crewLog({ event: "crew.stop", result: reason });
    beat();
    clock.advance(STALE_MS);
    const outcome = await watch("down");
    assert.deepEqual([outcome.action, outcome.exitCode], ["closed_by_crew", 0]);
    assert.deepEqual([incidents(), journal], [[], []]);
    assert.equal(readEvents(files.runsFolder).at(-1)?.event, "crew.stop");
  });
}

test("--down passes over the Reporter's lines after the crew's own stop", async (t) => {
  const { files, clock, beat, crewLog, watch, incidents, journal } = setUp(t);
  crewLog({ event: "crew.stop", result: "fatal" }, [
    { event: "report.warning", result: "the crew dashboard runs/index.html was not written" },
    { event: "report.voice", result: "skipped" },
  ]);
  beat();
  clock.advance(STALE_MS);
  const outcome = await watch("down");
  assert.deepEqual([outcome.action, outcome.exitCode], ["closed_by_crew", 0]);
  assert.deepEqual([incidents(), journal], [[], []]);
  assert.equal(readEvents(files.runsFolder).some(({ event }) => event === "crew.down"), false);
});

test("a reboot continues only a night that a crash, a kill, a hang-up, a stall or a failed preflight interrupted", (t) => {
  const file = join(tempFolder(t, "night-open"), "crew.sqlite");
  assert.equal(nightToResume(file).resume, false);
  const store = CrewStore.open(file);
  t.after(() => store.close());
  const at = "2026-12-17T00:00:00.000Z";
  const soon = new Date("2026-12-17T01:00:00.000Z");
  let starts = 0;
  const startAndStop = (runId: string, reason?: StopReason) => {
    // A second apart, so the newest night is the last one begun.
    const begun = new Date(Date.parse(at) + 1_000 * starts++).toISOString();
    const start = store.runs.begin(runId, 700, begun);
    if (reason !== undefined) store.runs.end(start, reason, begun);
  };
  startAndStop("night-1");
  assert.deepEqual(nightToResume(file, soon), { resume: true, why: "Night night-1 was interrupted by a crash, a kill or a reboot." });
  for (const reason of ["preflight_failed", "stalled", "hangup"] as const) {
    startAndStop("night-1", reason);
    assert.equal(nightToResume(file, soon).resume, true, reason);
  }
  startAndStop("night-1", "window_closed");
  assert.deepEqual(nightToResume(file, soon), { resume: false, why: "The last night is finished." });
  for (const reason of ["operator_stop", "fatal", "crash_loop", "circuit_open"] as const) {
    startAndStop(`night-${reason}`, reason);
    assert.deepEqual(nightToResume(file, soon), { resume: false, why: "The last night is finished." }, reason);
  }
});

test("a reboot never starts a night a person stopped, even one an older crew left open, nor one whose window passed", (t) => {
  const file = join(tempFolder(t, "night-open"), "crew.sqlite");
  const store = CrewStore.open(file);
  t.after(() => store.close());
  const at = "2026-12-17T00:00:00.000Z";
  const soon = new Date("2026-12-17T01:00:00.000Z");
  store.runs.begin("night-1", 700, at);
  for (const reason of ["operator_stop", "fatal", "crash_loop", "circuit_open"] as const) {
    // As an older crew wrote it: the stop is recorded, and the run stays open.
    store.db.prepare("UPDATE starts SET ended_at = ?, stop_reason = ?").run(at, reason);
    assert.deepEqual(nightToResume(file, soon), { resume: false, why: `Night night-1 stopped with ${reason}, which needs a person.` });
  }
  store.db.prepare("UPDATE starts SET ended_at = NULL, stop_reason = NULL").run();
  assert.equal(nightToResume(file, soon, 8 * 60 * 60_000).resume, true);
  assert.deepEqual(nightToResume(file, new Date("2026-12-17T08:00:00.000Z"), 8 * 60 * 60_000), {
    resume: false,
    why: "Night night-1 is not finished, but its window ended at 2026-12-17T08:00:00.000Z; the next start opens a new night.",
  });
});
