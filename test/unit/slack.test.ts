import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CredentialError } from "../../src/adapters/ask.js";
import type { TirionResult } from "../../src/adapters/tirion-result.js";
import type { CodeHost } from "../../src/adapters/types.js";
import { buildBlocks, hidePaths, PALETTE, type SlackContent } from "../../src/notify/blocks.js";
import { criticalContent } from "../../src/notify/messages.js";
import { jobKey } from "../../src/domain/job-key.js";
import { CLAIM_MS, enqueueMessage, Notifier, OutboxSender, webhooksFor } from "../../src/notify/notifier.js";
import { webhookProblem } from "../../src/notify/slack.js";
import { holdMergesFile } from "../../src/process/hold-merges.js";
import { createMask } from "../../src/runlog/mask.js";
import type { IssueFacts } from "../../src/store/jobs.js";
import type { CrewEvent } from "../../src/store/outbox.js";
import { CrewStore } from "../../src/store/store.js";
import { sha256 } from "../../src/util/hash.js";
import { GOOD } from "../fakes/world.js";
import { blocksOf, FakeSlack, sectionOf, type Received, type SlackMode } from "../fakes/slack-server.js";
import { ManualClock } from "../support/clock.js";
import { tempFolder } from "../support/files.js";
import { issue, TestNight } from "../support/night.js";

const MINUTE = 60_000;
const mask = createMask();

function openStore(t: TestContext): { store: CrewStore; file: string } {
  const file = join(tempFolder(t, "slack"), "crew.sqlite");
  const store = CrewStore.open(file);
  t.after(() => store.close());
  return { store, file };
}

function senderFor(store: CrewStore, slack: FakeSlack, clock: ManualClock, by = "test"): OutboxSender {
  const webhooks = webhooksFor({ webhooks: slack.webhooks(), allowPlainHttp: true, timeoutMs: 500 }, { mask, clock, signal: new AbortController().signal });
  return new OutboxSender(store.slack, webhooks, clock, by);
}

const said = (text: string): SlackContent => ({ severity: "info", fact: text, parts: [{ type: "lines", lines: [text] }] });

const put = (store: CrewStore, key: string, clock: ManualClock, kind: "summary" | "crew_down" = "summary"): boolean =>
  enqueueMessage(store.slack, { kind, key, content: said(`message ${key}`) }, { runId: "run-1", mask, at: clock.now() });

test("the outbox keeps a message across a close and a reopen, and it is sent once", async (t) => {
  const clock = new ManualClock();
  const file = join(tempFolder(t, "slack"), "crew.sqlite");
  const first = CrewStore.open(file);
  assert.ok(put(first, "crew_down:1", clock, "crew_down"));
  first.close();
  const store = CrewStore.open(file);
  t.after(() => store.close());
  assert.equal(store.slack.backlog(), 1);
  const slack = await FakeSlack.start(t);
  const sender = senderFor(store, slack, clock);
  assert.equal(await sender.sendDue(), 1);
  assert.equal(await sender.sendDue(), 0);
  assert.deepEqual(slack.received().map(({ route }) => route), ["critical"]);
  assert.equal(store.slack.backlog(), 0);
});

test("a message key is held back for 30 minutes", (t) => {
  const { store } = openStore(t);
  const clock = new ManualClock();
  assert.ok(put(store, "summary:a", clock));
  clock.advance(29 * MINUTE);
  assert.equal(put(store, "summary:a", clock), false);
  assert.ok(put(store, "summary:b", clock), "another key is not held back");
  clock.advance(2 * MINUTE);
  assert.ok(put(store, "summary:a", clock));
});

test("at most 10 messages go out in any minute", async (t) => {
  const { store } = openStore(t);
  const clock = new ManualClock();
  const slack = await FakeSlack.start(t);
  for (let number = 0; number < 15; number += 1) put(store, `summary:${number}`, clock);
  const sender = senderFor(store, slack, clock);
  assert.equal(await sender.sendDue(), 10);
  clock.advance(59_000);
  assert.equal(await senderFor(store, slack, clock, "another process").sendDue(), 0, "the count is shared through the database");
  clock.advance(2_000);
  assert.equal(await sender.sendDue(), 5);
  assert.equal(slack.received().length, 15);
});

test("a failing send waits 30 s, then longer, and Retry-After is respected", async (t) => {
  const { store } = openStore(t);
  const clock = new ManualClock();
  const slack = await FakeSlack.start(t, "fail");
  put(store, "summary:a", clock);
  const sender = senderFor(store, slack, clock);
  assert.equal(await sender.sendDue(), 0);
  const [failed] = store.slack.all();
  assert.equal(failed?.tries, 1);
  assert.match(failed?.lastError ?? "", /answered 500/);
  assert.ok(!(failed?.lastError ?? "").includes("/services/"), "the webhook's path is never in an error");
  clock.advance(29_000);
  assert.equal(await sender.sendDue(), 0);
  assert.equal(slack.http.requests.length, 1, "nothing is tried before the wait is over");
  slack.mode = "slow";
  clock.advance(1_000);
  assert.equal(await sender.sendDue(), 0);
  slack.mode = "ok";
  clock.advance(89_000);
  assert.equal(await sender.sendDue(), 0, "Retry-After asked for 90 s");
  clock.advance(1_000);
  assert.equal(await sender.sendDue(), 1);
});

test("a claimed message is not taken by another process until its claim runs out", (t) => {
  const { store } = openStore(t);
  const clock = new ManualClock();
  put(store, "summary:a", clock);
  const at = (): string => clock.now().toISOString();
  assert.ok(store.slack.claimNext("crew", at(), CLAIM_MS));
  assert.equal(store.slack.claimNext("watchdog", at(), CLAIM_MS), undefined);
  clock.advance(CLAIM_MS + 1);
  assert.ok(store.slack.claimNext("watchdog", at(), CLAIM_MS));
});

test("messages are masked, hide local paths, cannot mention anyone, and only critical ones say @here", () => {
  const secret = "a-secret-value-of-the-crew";
  const text = `<!channel> <@U123> & <https://x.example|click> in /home/owner/crew/state/crew.sqlite with ${secret}`;
  const content = criticalContent("The crew stopped: fatal.", text, [text]);
  const critical = JSON.parse(buildBlocks({ kind: "crew_stop", content, runId: "run-1", time: "2026-12-18T00:00:00.000Z" }, createMask([secret]))) as Received["body"];
  const section = sectionOf({ body: critical });
  assert.ok(section.startsWith("<!here> *The crew stopped: fatal.*\n"));
  assert.equal((section.match(/<[!@]/gu) ?? []).length, 1, "only the crew's own <!here>");
  assert.match(section, /&lt;!channel&gt; &lt;@U123&gt; &amp; &lt;https:\/\/x\.example\|click&gt;/u);
  assert.match(section, /in \[path\] with \[masked\]/u);
  assert.deepEqual(blocksOf({ body: critical }).map(({ type }) => type), ["header", "section", "context"]);
  const report = buildBlocks({ kind: "summary", content: said("x".repeat(5_000)), runId: "run-1", time: "t" }, mask);
  assert.ok(!report.includes("<!here>"));
  assert.ok(report.includes(" [cut]"));
  assert.equal(hidePaths("see https://github.com/owner/repo/pull/1 and library/module.py"), "see https://github.com/owner/repo/pull/1 and library/module.py");
});

test("only Slack's own webhooks are accepted", () => {
  const slackHook = ["https://hooks.", "slack.com/services/", "T0/B0/x"].join("");
  assert.equal(webhookProblem(slackHook), undefined);
  assert.match(webhookProblem("https://evil.example/services/T0/B0/x") ?? "", /not on/);
  assert.match(webhookProblem(["https://hooks.", "slack.com/other/x"].join("")) ?? "", /not an incoming webhook/);
  assert.match(webhookProblem("http://127.0.0.1:9/services/x") ?? "", /not on/);
  assert.equal(webhookProblem("http://127.0.0.1:9/services/x", true), undefined);
});

/** The parts of a night that show its pacing: the job steps in order, the rounds and the stop. */
function pacing(night: TestNight): unknown {
  return {
    jobs: night.jobs(),
    states: night.events("job.state").map(({ job_id, result }) => [job_id, result]),
    rounds: night.events("round.start").length,
    stop: night.events("crew.stop").map(({ result }) => result),
  };
}

for (const mode of ["fail", "hang"] as const satisfies readonly SlackMode[]) {
  test(`a Slack that ${mode === "fail" ? "answers 500" : "never answers"} slows no job`, async (t) => {
    const quiet = TestNight.with(t, { 1: {}, 2: { testsPass: [false, true] } });
    assert.equal(await quiet.run(), "window_closed");
    const slack = await FakeSlack.start(t, mode);
    const night = TestNight.with(t, { 1: {}, 2: { testsPass: [false, true] } });
    const started = Date.now();
    assert.equal(await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, timeoutMs: 200, pollMs: 5, flushMs: 300 } }), "window_closed");
    assert.deepEqual(pacing(night), pacing(quiet));
    assert.ok(Date.now() - started < 30_000);
    assert.ok(slack.http.requests.length > 0, "the crew did try to send");
    assert.equal(night.events("slack.failing").length, 1, "one line for the outage");
    assert.equal(night.events("crew.stop").at(-1)?.event, night.events().at(-1)?.event, "nothing is written after the stop");
    night.withStore((store) => assert.ok(store.slack.backlog() > 0, "the messages wait for the next start"));
  });
}

test("a critical issue that is not fixed is sent to critical with @here, and the report goes to report", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = new TestNight(tempFolder(t, "night"));
  night.world.create([
    { issue: issue(1, "CRITICAL"), script: { ...GOOD, testsPass: [false, false, false] } },
    { issue: issue(2, "MINOR"), script: { ...GOOD, testsPass: [false, false, false] } },
  ]);
  await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } });
  const parked = night.jobs().filter(({ state }) => state === "PARKED" || state === "QUARANTINED");
  assert.equal(parked.length, 2);
  const received = slack.received();
  const critical = received.filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, "the MINOR issue is only in the reports");
  assert.match(sectionOf(critical[0] ?? { route: "", body: { text: "", blocks: [] } }), /^<!here> \*A CRITICAL issue was not fixed\.\*\nCRITICAL python:S1481 in library\/module_1\.py was not fixed/u);
  const reports = received.filter(({ route }) => route === "report").map(({ body }) => body.text);
  // The report reads the same critical set as the notifier: the CRITICAL issue leads its headline, and it never says
  // that nothing needs you.
  const morning = reports.filter((text) => text.includes("Morning Report"));
  assert.equal(morning.length, 1, reports.join(" | "));
  assert.match(morning[0] ?? "", /^:rotating_light: Ewoibuilds Night Crew: Morning Report: Critical first: A CRITICAL issue was not fixed for python:S1481 in library\/module_1\.py at /u);
  assert.ok(!(morning[0] ?? "").includes("nothing needs you"), morning[0]);
  assert.ok(received.every(({ body }) => !JSON.stringify(body).includes(night.root)), "no local path reaches Slack");
});

test("a MINOR issue parked as permission_denied sends its critical message, led by the reason", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const denied = async (): Promise<TirionResult> => ({ exitCode: 1, classification: "permission_fail", sessionId: "s", tokens: 10, finalText: "", permissionsDenied: 1 });
  night.adapters = { ...night.adapters, builder: { fix: denied } };
  await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } });
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["PARKED", "permission_denied"]]);
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, JSON.stringify(critical));
  assert.match(sectionOf(critical[0] ?? { route: "", body: { text: "", blocks: [] } }), /^<!here> \*A job was stopped: permission_denied\.\*\nMINOR python:S1481 in library\/module_1\.py was not fixed \(PARKED\(permission_denied\)\)/u);
});

test("a new run says once, first, whether merges are held, with the autonomy table, and the start line says the same", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  mkdirSync(night.folders.state, { recursive: true });
  writeFileSync(holdMergesFile(night.folders.state), "");
  assert.equal(await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } }), "window_closed");
  const reports = slack.received().filter(({ route }) => route === "report");
  const starts = reports.filter(({ body }) => body.text.includes("Night Crew started"));
  assert.equal(starts.length, 1);
  assert.equal(reports[0], starts[0], "the first message of the night");
  const start = starts[0] ?? { route: "", body: { text: "", blocks: [] } };
  assert.equal(start.body.text, `${PALETTE.info.emoji} Ewoibuilds Night Crew started: merges held`);
  assert.equal(start.body.attachments?.[0]?.color, PALETTE.info.color);
  const shown = JSON.stringify(start.body);
  assert.ok(shown.includes("merges held (state/HOLD_MERGES present)"), shown);
  for (const row of ["tests: automerge", "docs: automerge", "library: automerge", "other: pr-only"]) assert.ok(shown.includes(row), row);
  const data = night.events("crew.start")[0]?.data;
  assert.equal(data?.["hold_merges"], true);
  assert.equal(data?.["merge_switch"], "merges held");
  assert.equal(data?.["autonomy"], "tests automerge, docs automerge, library automerge, other pr-only");
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "HELD_FOR_PERSON", park: null, attempts: 1 }]);
  assert.ok(!reports.some(({ body }) => JSON.stringify(body).includes("| Floor |")), "the decision card is never sent to Slack");
});

test("a CRITICAL issue skipped by the rule table sends nothing; three BLOCKER issues over the risk limit in one round send one message naming all three", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = new TestNight(tempFolder(t, "night"));
  night.world.create([
    { issue: { ...issue(1, "CRITICAL"), rule: "python:S1192", file: "arrow/locales.py" }, script: GOOD },
    ...[2, 3, 4].map((number) => ({ issue: issue(number, "BLOCKER"), script: GOOD })),
  ]);
  await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } });
  const skipped = night.events("job.state").filter(({ data }) => data?.["state"] === "SKIPPED");
  assert.deepEqual(skipped.map(({ data }) => data?.["mode"]).sort(), ["automerge", "automerge", "automerge", "skip"]);
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, JSON.stringify(critical));
  const section = sectionOf(critical[0] ?? { route: "", body: { text: "", blocks: [] } });
  assert.equal((section.match(/<!here>/gu) ?? []).length, 1, "@here once per message");
  assert.match(section, /^<!here> \*3 critical issues are over the limits\.\*\n/u);
  for (const number of [2, 3, 4]) assert.ok(section.includes(`BLOCKER python:S1481 in library/module_${number}.py`), section);
  assert.ok(!JSON.stringify(critical).includes("S1192"), "the skip by the rule table raises no alert");
  const morning = slack.received().find(({ body }) => body.text.includes("Morning Report"));
  assert.ok(JSON.stringify(morning).includes("1 critical issue skipped by our rule table (python:S1192 in arrow/locales.py)"), JSON.stringify(morning));
  night.withStore((store) => {
    const [message] = store.slack.all().filter(({ kind }) => kind === "critical_over_limits");
    assert.equal(store.slack.keysOf(message?.id ?? 0).length, 3, "the message records every job it covers");
  });
});

const LIMITS = { perNight: { jobs: 5, fixerRuns: 12, pullRequests: 5, merges: 5 } };

const criticalFacts = (number: number): IssueFacts => ({ ...issue(number, "CRITICAL"), fileHash: sha256(`file ${number}`) });

function notifierFor(store: CrewStore, slack: FakeSlack, clock: ManualClock): Notifier {
  return new Notifier({ store, mask, clock, runId: "run-1", limits: LIMITS, slack: { webhooks: slack.webhooks(), allowPlainHttp: true, timeoutMs: 500, flushMs: 2_000 } });
}

/** The `job.state` line of a CRITICAL job skipped with this mode, as the crew writes it. */
function skippedLine(store: CrewStore, number: number, mode: string, clock: ManualClock): CrewEvent {
  const facts = criticalFacts(number);
  const key = jobKey(facts);
  store.jobs.insert(key, facts, "scout", clock.now().toISOString());
  const data = { state: "SKIPPED", from: "DISCOVERED", file: facts.file, rule: facts.rule, severity: "CRITICAL", mode, note: mode === "skip" ? "skipped by policy" : "risk 3 is over the limit of 2" };
  return { time: clock.now().toISOString(), monoMs: 0, runId: "run-1", jobId: key, agent: "planner", event: "job.state", result: "SKIPPED", data };
}

test("12 over-limit CRITICAL jobs in one pass send one message with 10 lines and 'and 2 more', and a restart sends none of them again", async (t) => {
  const { store, file } = openStore(t);
  const clock = new ManualClock();
  const slack = await FakeSlack.start(t);
  const lines = Array.from({ length: 12 }, (_, index) => skippedLine(store, index + 1, "automerge", clock));
  const policy = skippedLine(store, 99, "skip", clock);
  const first = notifierFor(store, slack, clock);
  for (const line of [...lines, policy]) first.take(line);
  await first.finish(undefined);
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, JSON.stringify(critical));
  const [title, ...rest] = sectionOf(critical[0] ?? { route: "", body: { text: "", blocks: [] } }).split("\n");
  assert.equal(title, "<!here> *12 critical issues are over the limits.*");
  assert.equal(rest.length, 11, rest.join("\n"));
  assert.deepEqual(rest.slice(0, 10), Array.from({ length: 10 }, (_, index) => `CRITICAL python:S1481 in library/module_${index + 1}.py`));
  assert.equal(rest[10], "and 2 more");
  assert.match(critical[0]?.body.text ?? "", /^<!here> :rotating_light: 12 critical issues are over the limits: /u);
  const [saved] = store.slack.all();
  assert.deepEqual(store.slack.keysOf(saved?.id ?? 0), lines.map(({ jobId }) => `critical_over_limits:${jobId ?? ""}`));

  // A restart, hours later, with a new connection to the same database: the same lines send nothing.
  const again = CrewStore.open(file);
  t.after(() => again.close());
  clock.advance(6 * 60 * MINUTE);
  const second = notifierFor(again, slack, clock);
  for (const line of [...lines, policy]) second.take(line);
  await second.finish(undefined);
  assert.equal(slack.received().length, 1, "no job alerts twice");
  assert.equal(again.slack.all().length, 1);
});

test("one over-limit job alone keeps its own message, and a policy skip beside it sends nothing", async (t) => {
  const { store } = openStore(t);
  const clock = new ManualClock();
  const slack = await FakeSlack.start(t);
  const notifier = notifierFor(store, slack, clock);
  notifier.take(skippedLine(store, 1, "automerge", clock));
  notifier.take(skippedLine(store, 2, "skip", clock));
  await notifier.finish(undefined);
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1);
  assert.match(sectionOf(critical[0] ?? { route: "", body: { text: "", blocks: [] } }), /^<!here> \*A CRITICAL issue is over the limits\.\*\nCRITICAL python:S1481 in library\/module_1\.py is over the limits/u);
});

test("a night that ends on a refused credential sends one crew_stop critical message", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const real = night.adapters.codeHost;
  const push = async (): Promise<never> => {
    throw new CredentialError({ variable: "NIGHTCREW_GITHUB_TOKEN", host: "github.com", method: "POST", path: "/git-receive-pack", status: 401 });
  };
  night.adapters = { ...night.adapters, codeHost: Object.assign(Object.create(real) as CodeHost, { push }) };
  assert.equal(await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } }), "fatal");
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1);
  assert.match(critical[0]?.body.text ?? "", /^<!here> :rotating_light: Ewoibuilds Night Crew stopped: fatal: .*refused NIGHTCREW_GITHUB_TOKEN/u);
  assert.match(sectionOf(critical[0] ?? { route: "", body: { text: "", blocks: [] } }), /^<!here> \*The crew stopped: fatal\.\*\n.*refused NIGHTCREW_GITHUB_TOKEN/u);
  night.withStore((store) => assert.equal(store.slack.backlog(), 0));
});
