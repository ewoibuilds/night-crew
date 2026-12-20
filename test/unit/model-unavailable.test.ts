import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TirionBuilder } from "../../src/adapters/tirion-builder.js";
import { TirionModelProbe } from "../../src/adapters/tirion-probe.js";
import { judgeRun, type TirionResult } from "../../src/adapters/tirion-result.js";
import { TirionReviewer } from "../../src/adapters/tirion-reviewer.js";
import type { CrewAdapters, ModelProbe, ModelProbeAnswer, ReviewOutcome } from "../../src/adapters/types.js";
import { hostPaths } from "../../src/config/host.js";
import { MODEL_PROBE_TIRION_LIMITS } from "../../src/config/limits.js";
import { FIXER_MODEL, REVIEWER_MODEL } from "../../src/config/models.js";
import type { CrewOptions } from "../../src/crew.js";
import { OutcomesMemory } from "../../src/omega/outcomes-memory.js";
import { preflightChecks, runPreflight, type Exec } from "../../src/preflight/preflight.js";
import { createMask } from "../../src/runlog/mask.js";
import { StopControl } from "../../src/process/stop-control.js";
import type { Clock } from "../../src/util/clock.js";
import { FakeSlack, type Received } from "../fakes/slack-server.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";
import { SESSION_RESULT, stubTirion, wireEvent } from "../support/stub-tirion.js";

const MINUTE = 60_000;

/** Tirion's own words when the sign-in is lost. They must never reach Slack or a pull request. */
const TIRION_TEXT = "provider claude-plan: OAuth token expired, run claude auth login <!channel>";

/** The result file of a run that failed before the model answered, in the shape Tirion writes it. */
const UNREACHED_FILE = {
  exit_code: 1,
  exit_classification: "failure",
  session_id: "session-x",
  final_text: "",
  model_steps: 0,
  usage: { session: { input_tokens: null, output_tokens: null, estimated_usd_micros: null } },
  tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
  permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
};

const UNREACHED_STREAM =
  wireEvent("stream_header", { schema_version: 1 }) + wireEvent("failed", { message: TIRION_TEXT, session_cost: null, outcome: { status: "failed" } });

/** The same run as the fakes return it. */
const UNREACHED: TirionResult = {
  exitCode: 1,
  classification: "failure",
  sessionId: "session-x",
  tokens: null,
  usdMicros: null,
  finalText: "",
  modelSteps: 0,
  failedMessage: TIRION_TEXT,
};

const slackOf = (slack: FakeSlack) => ({ webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 });

const titled = (slack: FakeSlack, route: string, title: string): Received[] =>
  slack.received().filter((message) => message.route === route && message.body.text.includes(title));

/** A probe that answers from a list, the last answer repeating, and notes when it was asked. */
function fakeProbe(clock: Clock, answers: readonly boolean[], onProbe: (call: number) => void = () => undefined): ModelProbe & { readonly times: number[] } {
  const times: number[] = [];
  return {
    times,
    probe: async (): Promise<ModelProbeAnswer> => {
      times.push(clock.now().getTime());
      onProbe(times.length);
      const reachable = answers[Math.min(times.length, answers.length) - 1] ?? true;
      return reachable ? { reachable, detail: "the model answered" } : { reachable, detail: "the model answered no request: exit code 1 (failure)", failed: TIRION_TEXT };
    },
  };
}

/** The Fixer cannot reach the model on the runs listed, by number from 1; every other run is the fake's own. */
function unreachedFixer(adapters: CrewAdapters, runs: (run: number) => boolean): CrewAdapters["builder"] {
  let run = 0;
  return {
    fix: async (context, brief) => {
      run += 1;
      return runs(run) ? UNREACHED : adapters.builder.fix(context, brief);
    },
  };
}

/**
 * The preflight's own Tirion check, wired as `main.ts` wires it, with a Tirion that says no provider profile is
 * configured. Every other check passes, apart from the extra problems given.
 */
function signedOutPreflight(night: TestNight, extra: readonly string[] = []): NonNullable<CrewOptions["preflight"]> {
  const host = hostPaths({ HOME: night.root, PATH: "/usr/bin:/bin" });
  const exec: Exec = async () => ({ exitCode: 1, stdout: JSON.stringify({ data: { configured: false } }), stderr: "not signed in" });
  const SHA = "a".repeat(40);
  return async ({ modelReachable }) => {
    const checks = preflightChecks({
      host,
      git: "/usr/bin/git",
      folders: night.folders,
      limits: FAST_LIMITS,
      sandbox: "/nowhere/sandbox.sh",
      scratch: night.folders.state,
      providerProfiles: [FIXER_MODEL.providerProfile, REVIEWER_MODEL.providerProfile],
      ...(modelReachable === false ? { unreachableProfile: FIXER_MODEL.providerProfile } : {}),
      clone: { cloneProblem: async () => undefined, fetchMain: async () => SHA },
      codeHost: { mainHead: async () => SHA },
      gate: { read: async () => undefined },
      slack: async () => undefined,
      exec,
    }).filter(({ name }) => name === "tirion");
    const { problems, warnings } = await runPreflight(checks, createMask([]));
    return { problems: [...problems, ...extra], warnings };
  };
}

const states = (night: TestNight, issue = "AZ-1"): string[] =>
  night.events("job.state").filter(({ job_id: job }) => job?.startsWith(`${issue}.`)).map(({ data }) => String(data?.["state"]));

test("a run that ended before the model answered anything is model_unavailable, and the failed message is kept masked and cut", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder, mask: (text) => text.replaceAll("OAuth token", "[masked]") });
  stub.next(1, UNREACHED_FILE);
  stub.stream(UNREACHED_STREAM.replace(TIRION_TEXT, `${TIRION_TEXT}\\u0007 ${"x".repeat(400)}`));
  const result = await builder.fix(stub.context(), "brief");
  assert.deepEqual([result.exitCode, result.classification, result.modelSteps, result.tokens], [1, "failure", 0, null]);
  const judged = judgeRun(result, { crewStopped: false });
  assert.equal(judged.action, "model_unavailable");
  assert.doesNotMatch(judged.reason, /OAuth|channel/u, "the reason is the crew's own words");
  assert.match(result.failedMessage ?? "", /^provider claude-plan: \[masked\] expired/u);
  assert.ok([...(result.failedMessage ?? "")].length <= 203, "cut");
  assert.doesNotMatch(result.failedMessage ?? "", /\u0007/u, "no control characters");
});

test("a failed run without a failed event, or one that did make model requests, is still a failed attempt", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  stub.next(1, UNREACHED_FILE);
  assert.equal(judgeRun(await builder.fix(stub.context(), "brief"), { crewStopped: false }).action, "count_attempt", "no failed event");

  stub.next(1, { ...SESSION_RESULT, exit_code: 1, exit_classification: "failure", model_steps: 3 });
  stub.stream(UNREACHED_STREAM);
  const spent = await builder.fix(stub.context(), "brief");
  assert.deepEqual([spent.modelSteps, spent.tokens, spent.failedMessage], [3, 9_700, TIRION_TEXT]);
  assert.equal(judgeRun(spent, { crewStopped: false }).action, "count_attempt", "the model answered, then the run failed");

  stub.next(1, { ...UNREACHED_FILE, usage: { input_tokens: 10, output_tokens: 5 } });
  stub.stream(UNREACHED_STREAM);
  assert.equal(judgeRun(await builder.fix(stub.context(), "brief"), { crewStopped: false }).action, "count_attempt", "a token count");
});

test("Tirion's words for a reached usage limit or a lapsed sign-in make a run model_unavailable even after model steps, never a spent attempt or fatal", () => {
  const failed = (failedMessage: string, extra: Partial<TirionResult> = {}): TirionResult => ({
    exitCode: 1,
    classification: "failure",
    sessionId: "s",
    tokens: 9_700,
    modelSteps: 3,
    finalText: "",
    failedMessage,
    ...extra,
  });
  const cases: readonly [string, RegExp][] = [
    ["The request to the provider failed: quota exhausted; resets in 2h 10m (03:40)", /usage limit is reached/u],
    ["The provider's reply stopped early: the stated reset 01:00 has passed", /usage limit is reached/u],
    ["claude-plan is out of quota", /usage limit is reached/u],
    ["Claude Code isn't signed in. Run claude auth login", /sign-in lapsed/u],
    ["Claude Code is signed in with an API key, not a Claude plan", /sign-in lapsed/u],
  ];
  for (const [text, words] of cases) {
    const judged = judgeRun(failed(text), { crewStopped: false });
    assert.equal(judged.action, "model_unavailable", text);
    assert.match(judged.reason, words);
    assert.doesNotMatch(judged.reason, /claude auth|API key|resets in/u, "the reason is the crew's own words");
  }
  assert.equal(judgeRun(failed("quota exhausted; resets in 1h", { exitCode: 75, classification: "connection_lost" }), { crewStopped: false }).action, "model_unavailable");
  // Not Tirion's documented words: an ordinary failure, as before.
  assert.equal(judgeRun(failed("the tests failed with exit 1"), { crewStopped: false }).action, "count_attempt");
  // A wrong command stays fatal, and a crew stop stays a crew stop.
  assert.equal(judgeRun(failed("quota exhausted; resets in 1h", { exitCode: 2 }), { crewStopped: false }).action, "fatal");
  assert.equal(judgeRun(failed("quota exhausted; resets in 1h", { exitCode: 143 }), { crewStopped: true }).action, "crew_stopped");
});

test("a Fixer run stopped by the plan's usage limit sends the job back to PLANNED with no attempt spent, and the night waits for the model", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const real = night.adapters.builder;
  let limited = true;
  night.adapters = {
    ...night.adapters,
    builder: {
      fix: async (context, brief) => {
        if (!limited) return real.fix(context, brief);
        limited = false;
        return { exitCode: 1, classification: "failure", sessionId: "s", tokens: 4_000, modelSteps: 2, finalText: "", failedMessage: "quota exhausted; resets in 40m (02:10)" };
      },
    },
  };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  assert.equal(states(night)[5], "PLANNED", "back to PLANNED, not a failed attempt");
  const attempts = night.withStore((store) => store.attempts.ofJob(store.jobs.all()[0]?.key ?? "").map(({ number, status }) => [number, status]));
  assert.deepEqual(attempts, [[1, "discarded"], [2, "running"]], "the limited run is discarded, not spent");
  assert.ok(night.events("model.wait").length >= 1, "the night waited for the model");
});

test("the Reviewer reports model_unavailable with its own cause, and Tirion's text only in the failed message", async (t) => {
  const stub = stubTirion(t);
  const reviewer = new TirionReviewer({ host: stub.host, resultFolder: stub.resultFolder, worktrees: { diff: async () => ({ files: ["a.py"], patch: "+x" }) } });
  stub.next(1, UNREACHED_FILE);
  stub.stream(UNREACHED_STREAM);
  const outcome = await reviewer.review(stub.context("reviewer"), { baseSha: "a".repeat(40), candidateSha: "b".repeat(40) });
  assert.equal(outcome.outcome, "model_unavailable");
  assert.equal(outcome.failedMessage, TIRION_TEXT);
  assert.doesNotMatch(outcome.cause, /OAuth/u);
});

test("the probe is the Reviewer's command with the Fixer's model and one model request, in an empty throwaway folder, and says whether the model answered", async (t) => {
  const stub = stubTirion(t);
  const probe = new TirionModelProbe({ host: stub.host, resultFolder: stub.resultFolder });
  stub.next(0, SESSION_RESULT);
  const good = await probe.probe(new AbortController().signal);
  assert.equal(good.reachable, true);
  const args = stub.args().join(" ");
  assert.match(args, new RegExp(`--max-model-requests ${MODEL_PROBE_TIRION_LIMITS.maxModelRequests} --no-subagents`));
  assert.equal(MODEL_PROBE_TIRION_LIMITS.maxModelRequests, 1);
  assert.match(args, /--prompt-permission-mode fail-on-ask --shell-sandbox required/u);
  assert.match(args, new RegExp(`--mode ask --access workspace --build-provider-profile ${FIXER_MODEL.providerProfile} --build-base-model ${FIXER_MODEL.model}`, "u"));
  assert.equal(probe.providerProfile, FIXER_MODEL.providerProfile);
  const folder = stub.cwd();
  assert.ok(folder.startsWith(stub.resultFolder), "a throwaway folder beside the result files");
  assert.equal(existsSync(folder), false, "removed after the probe");

  stub.next(1, UNREACHED_FILE);
  stub.stream(UNREACHED_STREAM);
  const bad = await probe.probe(new AbortController().signal);
  assert.deepEqual([bad.reachable, bad.failed], [false, TIRION_TEXT]);
  assert.doesNotMatch(bad.detail, /OAuth/u);
  assert.deepEqual(readdirSync(stub.resultFolder).filter((name) => name.endsWith("-folder")), []);
});

test("an unreachable model returns the job to PLANNED with no Fixer run spent, alerts once, probes every 10 minutes and goes on", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const model = fakeProbe(night.adapters.clock, [true, false, true]);
  night.adapters = { ...night.adapters, builder: unreachedFixer(night.adapters, (run) => run === 1), model };
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  assert.deepEqual(states(night).slice(0, 5), ["DISCOVERED", "PLANNED", "LEASED", "WORKTREE_READY", "FIXING"]);
  assert.equal(states(night)[5], "PLANNED", "back to PLANNED, not a failed attempt");
  const [attempts, fixerRuns] = night.withStore((store) => [
    store.attempts.ofJob(store.jobs.all()[0]?.key ?? "").map(({ number, status }) => [number, status]),
    store.counts.count("fixerRuns", "1970-01-01T00:00:00.000Z"),
  ]);
  assert.deepEqual(attempts, [[1, "discarded"], [2, "running"]]);
  assert.equal(fixerRuns, 1, "only the run that reached the model counts");

  const [down, ...more] = night.events("model.unavailable");
  assert.equal(more.length, 0);
  assert.deepEqual([down?.critical, down?.data?.["found_by"], down?.data?.["tirion_failed"]], [true, "fixer", TIRION_TEXT]);
  assert.equal(night.events("model.probe").length, 1, "one probe failed");
  assert.equal(night.events("model.reachable").length, 1);
  const [, first, second] = model.times;
  assert.ok(first !== undefined && second !== undefined);
  assert.ok(second - first >= FAST_LIMITS.modelProbeMs && second - first < FAST_LIMITS.modelProbeMs + MINUTE, `${second - first} ms between probes`);
  assert.equal(FAST_LIMITS.modelProbeMs, 10 * MINUTE);

  const alerts = titled(slack, "critical", "The model is not reachable");
  assert.equal(alerts.length, 1, "one critical message per outage");
  const alert = JSON.stringify(alerts[0]?.body);
  assert.ok(alert.includes("claude auth login") && alert.includes("tirion providers show claude-plan") && alert.includes("every 10 minutes"), alert);
  assert.equal(titled(slack, "report", "The model is reachable again").length, 1);
  const everything = JSON.stringify([slack.received(), night.world.state.pullRequests]);
  assert.ok(!everything.includes("OAuth"), "Tirion's text reaches neither Slack nor a pull request");

  const report = night.report();
  assert.match(report, /Model unreachable: \d+ min, from \d\d:\d\d to \d\d:\d\d \(UTC\)\./u);
  assert.match(report, /## 2\. What went wrong\n\n(- .*\n)*- The model was unreachable for \d+ min, from \d\d:\d\d to \d\d:\d\d \(UTC\)\./u);
  assert.match(report, /the model was unreachable for \d+ min: check the sign-in/u);
});

test("a Reviewer that cannot reach the model discards its attempt, and the next one pushes a branch of its own", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const real = night.adapters.reviewer;
  let reviews = 0;
  const reviewer: CrewAdapters["reviewer"] = {
    model: real.model,
    promptVersion: real.promptVersion,
    review: async (context, commits): Promise<ReviewOutcome> => {
      reviews += 1;
      if (reviews > 1) return real.review(context, commits);
      return { outcome: "model_unavailable", reasons: [], cause: "the Reviewer could not reach the model", tokens: null, failedMessage: TIRION_TEXT };
    },
  };
  night.adapters = { ...night.adapters, reviewer, model: fakeProbe(night.adapters.clock, [true, true]) };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  assert.ok(states(night).join(" ").includes("REVIEWING PLANNED LEASED"), states(night).join(" "));
  const attempts = night.withStore((store) => store.attempts.ofJob(store.jobs.all()[0]?.key ?? "").map(({ status }) => status));
  assert.deepEqual(attempts, ["discarded", "running"]);
  assert.equal(Object.keys(night.world.state.branches).length, 2, "each attempt has its own branch");
  assert.equal(night.events("model.unavailable")[0]?.data?.["found_by"], "reviewer");
});

test("three outage returns in a row never open the circuit: the night waits each one out and goes on", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  // After each return one probe still finds the model out, then the next one reaches it: three real outages.
  const model = fakeProbe(night.adapters.clock, [true, false, true, false, true, false, true]);
  night.adapters = { ...night.adapters, builder: unreachedFixer(night.adapters, (run) => run <= 3), model };
  assert.equal(FAST_LIMITS.circuitBreaks, 3);
  const reason = await night.run();
  assert.equal(reason, "window_closed", JSON.stringify(night.events("crew.stop")[0]?.data));
  assert.equal(night.events("model.unavailable").length, 3, "one outage per return");
  assert.equal(night.events("model.reachable").length, 3);
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["MERGED", null]]);
  const attempts = night.withStore((store) => store.attempts.ofJob(store.jobs.all()[0]?.key ?? "").map(({ status }) => status));
  assert.deepEqual(attempts, ["discarded", "discarded", "discarded", "running"]);
});

test("a job the model left twice in a row while the probe between reached it is parked model_refused, and the night goes on", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const model = fakeProbe(night.adapters.clock, [true]);
  night.adapters = { ...night.adapters, builder: unreachedFixer(night.adapters, (run) => run <= 2), model };
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["PARKED", "model_refused"], ["MERGED", null]]);
  assert.deepEqual(states(night).slice(-2), ["FIXING", "PARKED"], "parked from its second run, not sent back again");
  assert.equal(night.events("model.unavailable").length, 1, "the second return begins no outage");
  const park = night.events("job.state").find(({ data }) => data?.["park"] === "model_refused");
  assert.notEqual(park?.critical, true, "model_refused is not critical");
  assert.match(String(park?.data?.["note"]), /twice in a row, while the probe between them reached it/u);
  const [attempts, fixerRuns] = night.withStore((store) => [
    store.attempts.ofJob(store.jobs.all()[0]?.key ?? "").map(({ status }) => status),
    store.counts.count("fixerRuns", "1970-01-01T00:00:00.000Z"),
  ]);
  assert.deepEqual(attempts, ["discarded", "discarded"]);
  assert.equal(fixerRuns, 1, "only the other job's run counts");
  assert.equal(slack.received().filter(({ route }) => route === "critical").length, 1, "only the outage is critical");
  const needsYou = /## 1\. Needs you\n\n([^#]*)\n## 2\./u.exec(night.report())?.[1] ?? "";
  assert.match(needsYou, /Needs a person: python:S1481 in library\/module\\_1\.py parked because the Fixer could not reach the model for this job twice in a row/u);

  // The outcomes memory never counts the park as a failure of the rule.
  const memory = new OutcomesMemory(join(night.root, "outcomes-check.json"));
  const [jobs, attemptsOf] = night.withStore((store) => {
    const all = store.jobs.all();
    return [all, new Map(all.map(({ key }) => [key, store.attempts.ofJob(key)]))] as const;
  });
  await memory.remember(jobs, (key) => attemptsOf.get(key) ?? []);
  assert.equal((await memory.failuresByRule(["python:S1481"])).get("python:S1481"), 0);
});

test("a failed probe at night start starts the night waiting, before the first scout, and night_start says so", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const model = fakeProbe(night.adapters.clock, [false, false, true]);
  night.adapters = { ...night.adapters, model };
  assert.equal(await night.run({ slack: slackOf(slack) }), "window_closed");

  const [start] = night.events("crew.start");
  assert.equal(start?.data?.["model_reachable"], false);
  const order = night.events().map(({ event }) => event);
  assert.ok(order.indexOf("model.unavailable") < order.indexOf("round.start"), order.join(" "));
  assert.ok(order.indexOf("model.reachable") < order.indexOf("round.start"), "no scout while the model is out");
  assert.equal(night.events("model.unavailable")[0]?.data?.["found_by"], "night_start");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  assert.equal(model.times.length, 3);
  assert.equal(titled(slack, "critical", "The model is not reachable").length, 1);
  const started = JSON.stringify(titled(slack, "report", "Night Crew started")[0]?.body);
  assert.ok(started.includes("not reachable, the night waits for it"), started);
  assert.match(night.report(), /Model unreachable: 20 min, from \d\d:\d\d to \d\d:\d\d \(UTC\)\./u);
});

test("a reachable model at night start is in crew.start, and the report has no outage line", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  night.adapters = { ...night.adapters, model: fakeProbe(night.adapters.clock, [true]) };
  assert.equal(await night.run(), "window_closed");
  assert.equal(night.events("crew.start")[0]?.data?.["model_reachable"], true);
  assert.deepEqual(night.events("model.unavailable"), []);
  assert.doesNotMatch(night.report(), /Model unreachable/u);
});

test("a stop during the wait for the model ends the wait at once, with no probe and no job", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const stop = new StopControl();
  const clock = night.adapters.clock;
  const stopping: Clock = {
    now: () => clock.now(),
    monoMs: () => clock.monoMs(),
    sleep: async (ms, signal) => {
      // Only the wait for the model sleeps this long this early in the night.
      if (ms > FAST_LIMITS.modelProbeMs - MINUTE && ms <= FAST_LIMITS.modelProbeMs) stop.ask({ reason: "operator_stop", note: "a test stop" });
      return clock.sleep(ms, signal);
    },
  };
  const model = fakeProbe(clock, [false]);
  night.adapters = { ...night.adapters, clock: stopping, model };
  assert.equal(await night.run({ stop }), "operator_stop");
  assert.equal(model.times.length, 1, "only the probe at night start");
  assert.equal(night.events("model.wait").length, 1);
  assert.deepEqual(night.events("model.probe"), []);
  assert.deepEqual(night.world.calls("fixer"), []);
  assert.deepEqual(night.world.calls("scout"), []);
});

test("a lost sign-in at start begins an outage: the provider check only warns, the night waits, and one critical line is sent", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const model = fakeProbe(night.adapters.clock, [false, true]);
  night.adapters = { ...night.adapters, model };
  assert.equal(await night.run({ slack: slackOf(slack), preflight: signedOutPreflight(night) }), "window_closed");

  const [warning, ...more] = night.events("preflight.warning");
  assert.equal(more.length, 0);
  assert.match(warning?.result ?? "", /^tirion: the provider profile claude-plan is not ready/u);
  assert.equal(night.events("model.unavailable")[0]?.data?.["found_by"], "night_start");
  assert.equal(night.events("model.wait").length, 1, "the night waited for the model");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, JSON.stringify(critical));
  assert.match(critical[0]?.body.text ?? "", /The model is not reachable/u);
  assert.notEqual(night.events("crew.stop")[0]?.result, "preflight_failed");
});

test("with the model out at start, any other preflight problem still stops the start as preflight_failed and sends it, masked", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const secret = "a-secret-clone-token-value";
  night.adapters = { ...night.adapters, model: fakeProbe(night.adapters.clock, [false]) };
  const preflight = signedOutPreflight(night, [`clone: the clone has changes of its own: ${secret}`, "reboot: a reboot is pending"]);
  assert.equal(await night.run({ slack: slackOf(slack), preflight, secrets: [secret] }), "preflight_failed");

  assert.deepEqual(night.events("model.unavailable"), [], "no outage begins for a start that does not run");
  assert.deepEqual(night.world.calls(), []);
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, JSON.stringify(critical));
  const body = JSON.stringify(critical[0]?.body);
  assert.match(critical[0]?.body.text ?? "", /Ewoibuilds Night Crew stopped: preflight_failed: 2 preflight problems/u);
  assert.ok(body.includes("The night did not start: the preflight failed."), body);
  assert.ok(body.includes("clone: the clone has changes of its own: [masked]") && body.includes("reboot: a reboot is pending"), body);
  assert.ok(!body.includes(secret), "masked");
  assert.ok(!body.includes("tirion: "), "the signed-out profile is only a warning");

  // The same problems at the next start send nothing new.
  assert.equal(await night.run({ slack: slackOf(slack), preflight, secrets: [secret] }), "preflight_failed");
  assert.equal(slack.received().filter(({ route }) => route === "critical").length, 1);
});
