import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { NoAnswerError } from "../../src/adapters/ask.js";
import type { QualityGate } from "../../src/adapters/types.js";
import { MAIN_RED_FIX, MAIN_UNREAD_FIX, holdMergesFile } from "../../src/process/hold-merges.js";
import { FakeSlack, type Received } from "../fakes/slack-server.js";
import { TestNight } from "../support/night.js";

const slackOf = (slack: FakeSlack) => ({ webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 });

const critical = (slack: FakeSlack, title: string): Received[] =>
  slack.received().filter(({ route, body }) => route === "critical" && body.text.includes(title));

const mainReadings = (night: TestNight, when: string) => night.events("gate.main").filter(({ data }) => data?.["when"] === when);

const heldBy = (night: TestNight) => night.withStore((store) => store.jobs.all().map(({ state, heldBy: by }) => [state, by]));

/** Main's newest analysis is of its head, with this gate. */
function redMain(night: TestNight, status: string): string {
  const { mainSha } = night.world.state;
  night.world.change(({ gates }) => ({
    gates: { ...gates, [`main@${mainSha}`]: { sha: mainSha, status, complete: true, problems: ["SonarQube: new_coverage is 61.0 (ERROR, the limit is LT 80)"] } },
  }));
  return mainSha;
}

test("main's gate red after a merge turns merges off by the switch, says so once as critical, and holds the next job", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {}, 2: {} });
  night.world.change(() => ({ mainGates: ["ERROR"] }));
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  assert.deepEqual(night.jobs().map(({ state }) => state).sort(), ["HELD_FOR_PERSON", "MERGED"]);
  assert.deepEqual(heldBy(night).find(([state]) => state === "HELD_FOR_PERSON"), ["HELD_FOR_PERSON", "switch"]);
  assert.equal(night.world.calls("merge").length, 1, "only the first job merged");
  const merged = night.world.state.pullRequests.find(({ status }) => status === "merged");
  const mergeSha = merged?.mergeSha ?? "";
  assert.ok(existsSync(holdMergesFile(night.folders.state)), "the crew turned the switch on");
  assert.match(readFileSync(holdMergesFile(night.folders.state), "utf8"), /main's gate went red after pull request \d+/u);

  const [reading, ...more] = mainReadings(night, "after_merge");
  assert.equal(more.length, 0);
  assert.equal(reading?.result, "not_ok");
  assert.deepEqual([reading?.data?.["sha"], reading?.data?.["status"], reading?.data?.["pr"]], [mergeSha, "ERROR", merged?.number]);
  const [held] = night.events("merges.held_by_crew");
  assert.equal(held?.critical, true);
  assert.equal(held?.data?.["note"], MAIN_RED_FIX);
  const step = night.events("step.done").find(({ data }) => data?.["step"] === "merge" && data["merges_held"] !== undefined);
  assert.deepEqual([step?.data?.["main_gate"], step?.data?.["merges_held"]], ["not_ok", true]);

  const sent = critical(slack, "Main's quality gate is red");
  assert.equal(sent.length, 1, "one critical message");
  const shown = JSON.stringify(sent[0]?.body);
  assert.ok(shown.includes(`pull request ${merged?.number ?? 0} merged as ${mergeSha}`), shown);
  assert.ok(shown.includes("new_coverage is 61.0"), "the failing condition");
  assert.ok(shown.includes(MAIN_RED_FIX), "the prepared fix");
});

test("no analysis of the merge commit before the gate deadline holds merges, and the message says the analysis did not come", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {}, 2: {} });
  night.world.change(() => ({ mainGateMissing: true }));
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  assert.deepEqual(night.jobs().map(({ state }) => state).sort(), ["HELD_FOR_PERSON", "MERGED"]);
  assert.equal(night.world.calls("merge").length, 1);
  assert.ok(existsSync(holdMergesFile(night.folders.state)));
  const [reading] = mainReadings(night, "after_merge");
  assert.deepEqual([reading?.result, reading?.data?.["status"]], ["unavailable", "no analysis in time"]);
  // A gate that could not be read is never called red, in the log, in Slack or in the report.
  const pr = night.world.state.pullRequests.find(({ status }) => status === "merged")?.number ?? 0;
  const [held] = night.events("merges.held_by_crew");
  assert.equal(held?.result, `main's gate could not be read after pull request ${pr} (no analysis in time), so merges are held`);
  assert.equal(held?.data?.["note"], MAIN_UNREAD_FIX);
  assert.deepEqual(critical(slack, "Main's quality gate is red"), []);
  const sent = critical(slack, "Main's quality gate could not be read");
  assert.equal(sent.length, 1);
  assert.ok(JSON.stringify(sent[0]?.body).includes(`main's gate could not be read after pull request ${pr} (no analysis in time)`));
  const report = night.report();
  assert.ok(report.includes(`could not be read after pull request ${pr} (no analysis in time)`), report);
  assert.doesNotMatch(report, /went red|gate is red|gate is no analysis/u);
});

/** What the HTTP client throws when the network failed. */
const unreachable = (): NoAnswerError => new NoAnswerError("SonarQube", "unexplained", new Error("GET /api/x failed: fetch failed: ENETUNREACH"), "SonarQube");

/**
 * SonarQube stops answering at the first read of a merge commit, until the first probe: an outage starts after the
 * merge, and main's gate could not be read. `onProbe` runs at each probe.
 */
function outageAfterMerge(night: TestNight, onProbe: () => void = () => undefined): void {
  const real = night.adapters.gate;
  let wentDown = false;
  let down = false;
  const gate: QualityGate = {
    ...real,
    read: async (target) => {
      const merged = night.world.state.pullRequests.some(({ mergeSha }) => mergeSha === target.sha);
      if (merged && !wentDown) {
        wentDown = true;
        down = true;
      }
      if (down) throw unreachable();
      return real.read(target);
    },
    ping: async () => {
      onProbe();
      down = false;
    },
  };
  night.adapters = { ...night.adapters, gate };
}

/** SonarQube stops answering at its first read of the night, until the first probe. */
function outageAtFirstRead(night: TestNight): void {
  const real = night.adapters.gate;
  let reads = 0;
  let down = false;
  const gate: QualityGate = {
    ...real,
    read: async (target) => {
      reads += 1;
      if (reads === 1) down = true;
      if (down) throw unreachable();
      return real.read(target);
    },
    ping: async () => {
      down = false;
    },
  };
  night.adapters = { ...night.adapters, gate };
}

test("a hold set only because main's gate could not be read is lifted by the crew after the outage, when main reads complete and OK", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {}, 2: {} });
  outageAfterMerge(night);
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  const [held] = night.events("merges.held_by_crew");
  assert.equal(held?.data?.["reading"], "unread");
  assert.match(String(held?.result), /^main's gate could not be read after pull request \d+ \(.*ENETUNREACH.*\), so merges are held$/u);
  assert.equal(night.events("outage.started").length, 1);
  assert.equal(night.events("outage.ended").length, 1);
  const [released, ...more] = night.events("merges.released_by_crew");
  assert.equal(more.length, 0);
  const head = night.world.state.mainSha;
  assert.match(String(released?.result), /^main's gate was read again: OK at [0-9a-f]+, complete, for main's current head/u);
  assert.deepEqual([released?.data?.["status"], released?.data?.["complete"]], ["OK", true]);
  const order = night.events().map(({ event }) => event);
  assert.ok(order.indexOf("merges.released_by_crew") > order.indexOf("outage.ended"), "after the outage ended");
  assert.equal(existsSync(holdMergesFile(night.folders.state)), false, "the crew deleted its own switch");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "MERGED"], "the next job merged");
  assert.equal(night.world.state.mainSha, head);

  assert.deepEqual(critical(slack, "Main's quality gate is red"), []);
  assert.equal(critical(slack, "Main's quality gate could not be read").length, 1);
  const lifted = slack.received().filter(({ route, body }) => route === "report" && body.text.includes("lifted its own merge hold"));
  assert.equal(lifted.length, 1);
  assert.ok(JSON.stringify(lifted[0]?.body).includes("OK at "));
  assert.equal(slack.received().filter(({ body }) => body.text.includes("An outside service is not answering")).length, 1);
  assert.equal(slack.received().filter(({ route, body }) => route === "critical" && body.text.includes("outside service")).length, 0, "no @here for an outage");
});

test("a hold from a complete red reading after a merge stays after an outage", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  night.world.change(() => ({ mainGates: ["ERROR"] }));
  const real = night.adapters.gate;
  let down = false;
  let after = 0;
  const gate: QualityGate = {
    ...real,
    read: async (target) => {
      // The first read after main went red finds SonarQube out, until the first probe.
      if (existsSync(holdMergesFile(night.folders.state)) && (after += 1) === 1) down = true;
      if (down) throw unreachable();
      return real.read(target);
    },
    ping: async () => {
      down = false;
    },
  };
  night.adapters = { ...night.adapters, gate };
  assert.equal(await night.run(), "window_closed");

  assert.equal(down, false);
  assert.equal(night.events("merges.held_by_crew")[0]?.data?.["reading"], "red");
  assert.equal(night.events("outage.ended").length, 1, "an outage came and went");
  assert.deepEqual(night.events("merges.released_by_crew"), []);
  assert.ok(existsSync(holdMergesFile(night.folders.state)));
  assert.match(readFileSync(holdMergesFile(night.folders.state), "utf8"), /main's gate went red after pull request \d+/u);
  assert.deepEqual(night.jobs().map(({ state }) => state).sort(), ["HELD_FOR_PERSON", "MERGED"]);
});

test("the start-of-night hold for a red main stays after an outage", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  redMain(night, "ERROR");
  outageAtFirstRead(night);
  assert.equal(await night.run(), "window_closed");

  assert.equal(night.events("outage.ended").length, 1, "an outage came and went");
  assert.deepEqual(night.events("merges.released_by_crew"), []);
  assert.ok(existsSync(holdMergesFile(night.folders.state)));
  assert.deepEqual(night.jobs().map(({ state }) => state), ["HELD_FOR_PERSON"]);
  assert.deepEqual(night.world.calls("merge"), []);
});

test("a hold file a person wrote over the crew's text is never lifted by the crew", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const personal = "held by the owner until the release is cut";
  outageAfterMerge(night, () => writeFileSync(holdMergesFile(night.folders.state), `${personal}\n`));
  assert.equal(await night.run(), "window_closed");

  assert.equal(night.events("merges.held_by_crew")[0]?.data?.["reading"], "unread");
  assert.equal(night.events("outage.ended").length, 1);
  assert.deepEqual(night.events("merges.released_by_crew"), []);
  assert.equal(readFileSync(holdMergesFile(night.folders.state), "utf8").trim(), personal);
  assert.deepEqual(night.jobs().map(({ state }) => state).sort(), ["HELD_FOR_PERSON", "MERGED"]);
});

test("main's gate OK after each merge leaves merges allowed, and each reading is in the run log", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {}, 2: {} });
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "MERGED"]);
  assert.equal(existsSync(holdMergesFile(night.folders.state)), false);
  const readings = mainReadings(night, "after_merge");
  assert.deepEqual(readings.map(({ result, data }) => [result, data?.["status"]]), [["ok", "OK"], ["ok", "OK"]]);
  assert.deepEqual(night.events("merges.held_by_crew"), []);
  assert.deepEqual(critical(slack, "Main's quality gate is red"), []);
});

test("main's newest analysis red at night start: the night starts with merges held, and night_start says so", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const sha = redMain(night, "ERROR");
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  const [start] = night.events();
  assert.equal(start?.event, "crew.start", "the start line stays first");
  assert.deepEqual(
    [start?.data?.["hold_merges"], start?.data?.["held_by_crew"], start?.data?.["main_gate"], start?.data?.["main_gate_sha"]],
    [true, true, "ERROR", sha],
  );
  assert.deepEqual(mainReadings(night, "night_start").map(({ result, data }) => [result, data?.["sha"]]), [["not_ok", sha]]);
  assert.ok(existsSync(holdMergesFile(night.folders.state)));
  assert.deepEqual(night.jobs().map(({ state }) => state), ["HELD_FOR_PERSON"]);
  assert.deepEqual(night.world.calls("merge"), []);

  const starts = slack.received().filter(({ body }) => body.text.includes("Night Crew started"));
  assert.equal(starts.length, 1);
  assert.match(starts[0]?.body.text ?? "", /^\S+ Ewoibuilds Night Crew started: merges held$/u);
  const shown = JSON.stringify(starts[0]?.body);
  assert.ok(shown.includes(`ERROR at ${sha}`), shown);
  assert.ok(shown.includes("the crew turned merges off"), shown);
  assert.ok(shown.includes(MAIN_RED_FIX), shown);
});

test("main's gate not read at night start leaves merges allowed and records why", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  night.adapters = { ...night.adapters, gate: { ...night.adapters.gate, mainGate: async () => Promise.reject(new Error("503 Service Unavailable\nmore")) } };
  assert.equal(await night.run(), "window_closed");

  const [start] = night.events();
  assert.deepEqual([start?.data?.["hold_merges"], start?.data?.["held_by_crew"], start?.data?.["main_gate"]], [false, false, "not read: 503 Service Unavailable"]);
  assert.deepEqual(mainReadings(night, "night_start").map(({ result }) => result), ["not_read"]);
  assert.equal(existsSync(holdMergesFile(night.folders.state)), false);
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
});
