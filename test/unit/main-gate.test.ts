import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { MAIN_RED_FIX, holdMergesFile } from "../../src/process/hold-merges.js";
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
  assert.match(readFileSync(holdMergesFile(night.folders.state), "utf8"), /main's gate is ERROR/u);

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
  const sent = critical(slack, "Main's quality gate is red");
  assert.equal(sent.length, 1);
  assert.ok(JSON.stringify(sent[0]?.body).includes("main's gate: no analysis in time"));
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
