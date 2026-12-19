import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowedLink, pullRequestUrl } from "../../src/domain/links.js";
import { buildBlocks, slackLink } from "../../src/notify/blocks.js";
import { reportContent } from "../../src/notify/messages.js";
import { buildDashboard, DASHBOARD_CSP, escapeHtml } from "../../src/report/dashboard.js";
import { buildReport, CONTINUED_RUN, reportFacts, type ReportFacts } from "../../src/report/morning-report.js";
import { ruleWords } from "../../src/report/rule-words.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { createMask } from "../../src/runlog/mask.js";
import { blocksOf, type Received } from "../fakes/slack-server.js";

const line = (time: string, event: string, result: string, data: LogLine["data"] = {}, job: string | null = null, critical = false): LogLine => ({
  time: `2026-12-17T${time}:00.000Z`,
  mono_ms: 0,
  run_id: "night-1",
  job_id: job,
  agent: "supervisor",
  event,
  result,
  data,
  prev_hash: "",
  ...(critical ? { critical: true } : {}),
});

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };
const WHERE = { file: "arrow/core.py", rule: "python:S1481", issue: "AZ-1" };
const SHA = "0123456789abcdef0123456789abcdef01234567";

const merged = (job: string, time: string, pr: unknown, extra: LogLine["data"] = {}): LogLine[] => [
  line(time, "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 1, candidates: 2 }, job),
  line(time, "step.done", "merge: passed", { step: "merge", merged_sha: SHA, updated: false }, job),
  line(time, "job.state", "MERGED", { ...WHERE, ...extra, state: "MERGED", pr: pr as number }, job),
  line(time, "gate.main", "ok", { when: "after_merge", pr: pr as number, sha: SHA, status: "OK" }, job),
];

const GOOD_NIGHT: readonly LogLine[] = [
  line("00:00", "crew.start", "new run"),
  line("00:01", "sonar.count", "10 open", { when: "before", open: 10, round: 1 }),
  ...merged("A", "00:10", 7),
  line("00:50", "sonar.count", "9 open", { when: "after", open: 9 }),
  line("01:00", "crew.stop", "window_closed"),
];

test("the headline of a good night says what was done and that nothing needs you", () => {
  const facts = reportFacts(GOOD_NIGHT, "UTC", { links: LINKS });
  assert.equal(facts.tone, "clean");
  assert.equal(
    facts.headline,
    "Quiet night, nobody woken: while you slept the crew fixed 1 SonarQube issue and merged 1 pull request; 0 jobs were parked and nothing needs you urgently.",
  );
  assert.deepEqual(facts.needsYou, { empty: true, items: [{ text: "Nothing needs you. Go get coffee." }] });
  assert.deepEqual(facts.wentWell.items.map(({ text }) => text), [
    "1 fix merged in 1 pull request.",
    "1 SonarQube issue fewer: 10 open before, 9 after.",
    "Main's SonarQube gate read green after every merge (1 of 1).",
  ]);
  assert.match(buildReport(GOOD_NIGHT, "UTC"), /## 2\. What went wrong\n\nNothing went wrong that the log shows\.\n/u);
});

test("the headline of a night with nothing merged says so first, then the main reason", () => {
  const events = [
    line("00:00", "crew.start", "new run"),
    line("00:10", "job.state", "PARKED(gate_not_ok)", { ...WHERE, state: "PARKED", park: "gate_not_ok", note: "the gate is red" }, "A"),
    line("01:00", "crew.stop", "window_closed"),
  ];
  assert.equal(
    reportFacts(events, "UTC").headline,
    "Nothing merged tonight; the main reason: 1 job was parked (the SonarQube gate did not pass), and nothing needs you urgently.",
  );
});

test("the headline of a critical night leads with the critical item, and of a cut-short night with the stop", () => {
  const critical = [...GOOD_NIGHT.slice(0, -1), line("00:30", "crew.incident", "unexpected error", { note: "boom" }, null, true), GOOD_NIGHT.at(-1) as LogLine];
  assert.match(reportFacts(critical, "UTC").headline, /^Critical first: crew\.incident unexpected error at 00:30 UTC; the crew also fixed 1 SonarQube issue/u);
  const cut = [...GOOD_NIGHT.slice(0, -1), line("00:40", "crew.stop", "operator_stop")];
  assert.match(reportFacts(cut, "UTC").headline, /^Cut short: the night stopped with operator_stop at 00:40 UTC; before that the crew fixed 1 SonarQube issue/u);
});

test("needs you is ordered: critical items, held pull requests, parks for a person, open outages, a red main gate", () => {
  const events = [
    line("00:00", "crew.start", "new run"),
    line("00:01", "gate.main", "not_ok", { when: "after_merge", pr: 3, sha: SHA, status: "ERROR" }, "M"),
    line("00:02", "model.unavailable", "not reachable", { since: "2026-12-17T00:02:00.000Z" }, null, true),
    line("00:03", "job.state", "PARKED(conflict)", { ...WHERE, state: "PARKED", park: "conflict", note: "conflict with main" }, "P", true),
    line("00:04", "job.state", "HELD_FOR_PERSON(policy)", { ...WHERE, state: "HELD_FOR_PERSON", held: "policy", kind: "other", pr: 9 }, "H"),
    line("00:05", "crew.incident", "unexpected error", { note: "boom" }, null, true),
  ];
  const facts = reportFacts(events, "UTC", { links: LINKS });
  const texts = facts.needsYou.items.map(({ text }) => text);
  assert.equal(texts.length, 5, texts.join("\n"));
  assert.match(texts[0] ?? "", /^Critical: 00:05 UTC crew\.incident unexpected error: boom$/u);
  assert.equal(texts[1], "Held for a person, by policy, other changes are pr-only: pull request 9");
  assert.deepEqual(facts.needsYou.items[1]?.links, [{ label: "pull request 9", url: "https://github.com/owner/fork/pull/9" }]);
  assert.match(texts[2] ?? "", /^Needs a person: PARKED\(conflict\) python:S1481 in arrow\/core\.py: conflict with main \(the branch conflicts with main\)$/u);
  assert.match(texts[3] ?? "", /^The model has been unreachable since 00:02 UTC/u);
  assert.match(texts[4] ?? "", /^Main's SonarQube gate is ERROR at 0123456 after pull request 3, so merges are held/u);
});

test("what went wrong lists a failed candidate, an outage and a restart in plain words", () => {
  const events = [
    line("00:00", "crew.start", "new run"),
    line("00:01", "job.state", "LEASED", { ...WHERE, state: "LEASED" }, "A"),
    line("00:02", "step.done", "decide: passed", { step: "decide", candidate: 1, candidate_failed: "the pytest-3.14 check failed" }, "A"),
    line("00:10", "model.unavailable", "not reachable", { since: "2026-12-17T00:10:00.000Z" }),
    line("00:30", "model.reachable", "reachable", { until: "2026-12-17T00:30:00.000Z" }),
    line("00:13", "crew.start", CONTINUED_RUN, { stopped_at: "2026-12-17T00:12:00.000Z", crashed: false }),
    line("00:13", "crew.resumed", "", { step: "review", number: 4, of: 6, stopped_at: "2026-12-17T00:12:00.000Z" }),
    line("01:00", "crew.stop", "window_closed"),
  ];
  const wrong = reportFacts(events, "UTC").wentWrong.items.map(({ text }) => text);
  assert.ok(wrong.includes("Candidate 1 for python:S1481 in arrow/core.py failed because the pytest-3.14 check failed."), wrong.join("\n"));
  assert.ok(wrong.includes("The model was unreachable for 20 min, from 00:10 to 00:30 (UTC)."), wrong.join("\n"));
  assert.ok(wrong.includes("00:12 the process stopped. 00:13 picked up again from step 4 of 6."), wrong.join("\n"));
  assert.match(buildReport(events, "UTC"), /- 00:12 the process stopped\. 00:13 picked up again from step 4 of 6\.\n/u);
});

test("links are built only from valid values and the settings; an invalid value leaves its link out and is never printed raw", () => {
  const good = reportFacts(GOOD_NIGHT, "UTC", { links: LINKS }).changes[0];
  assert.equal(good?.prUrl, "https://github.com/owner/fork/pull/7");
  assert.equal(good?.commitUrl, `https://github.com/owner/fork/commit/${SHA}`);
  assert.equal(good?.commit, "0123456");
  assert.equal(good?.issueUrl, "https://sonarcloud.io/project/issues?id=owner_fork&open=AZ-1");
  assert.equal(good?.rulePageUrl, "https://rules.sonarsource.com/python/RSPEC-1481/");
  assert.equal(good?.ruleWords, "an unused local variable");
  assert.equal(ruleWords("python:S9999"), "python:S9999");

  const bad = [
    line("00:00", "crew.start", "new run"),
    line("00:10", "step.done", "merge: passed", { step: "merge", merged_sha: "not-a-sha<x>" }, "B"),
    line("00:10", "job.state", "MERGED", { file: "arrow/x.py", rule: "python:S1<b>", issue: "AZ<i>", state: "MERGED", pr: '7"><script>' }, "B"),
    line("01:00", "crew.stop", "window_closed"),
  ];
  const change = reportFacts(bad, "UTC", { links: LINKS }).changes[0];
  for (const key of ["pr", "prUrl", "commit", "commitUrl", "issueUrl", "rulePageUrl"] as const) assert.equal(change?.[key], undefined, key);
  const markdown = buildReport(bad, "UTC", { links: LINKS });
  assert.ok(!markdown.includes("](https://"), "no link at all");
  for (const raw of ["<b>", "<i>", "<script>", "not-a-sha<x>"]) assert.ok(!markdown.includes(raw), raw);
  const html = buildDashboard(reportFacts(bad, "UTC", { links: LINKS }), { timeZone: "UTC", links: LINKS, mask: createMask(), markdownFile: "x.md" });
  for (const raw of ["<b>", "<i>", "<script", "not-a-sha"]) assert.ok(!html.includes(raw), raw);
  assert.equal(pullRequestUrl({ githubRepo: "owner/../evil" }, 7), undefined);
  assert.equal(pullRequestUrl({ githubRepo: "owner/fork" }, 0), undefined);
  assert.equal(reportFacts(GOOD_NIGHT, "UTC").changes[0]?.prUrl, undefined, "no settings, no link");
});

const dashboard = (facts: ReportFacts): string => buildDashboard(facts, { timeZone: "UTC", links: LINKS, mask: createMask(), markdownFile: "2026-12-17/morning-report-night-1.md", lastHash: "ab".repeat(32) });

test("the dashboard escapes every value with one function and carries the CSP line", () => {
  assert.equal(escapeHtml(`<script>alert("x")</script> & 'y'`), "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;");
  assert.equal(escapeHtml("javascript:alert(1)"), "javascript:alert(1)", "text stays text");
  assert.equal(isAllowedLink("javascript:alert(1)"), false);
  const facts = reportFacts(GOOD_NIGHT, "UTC", { links: LINKS });
  const hostile: ReportFacts = {
    ...facts,
    headline: `<script>alert("x")</script> & 'y'`,
    changes: facts.changes.map((change) => ({ ...change, prUrl: "javascript:alert(1)", commitUrl: "https://evil.example/x", file: "<img src=x onerror=alert(1)>" })),
  };
  const html = dashboard(hostile);
  assert.ok(html.includes(DASHBOARD_CSP));
  assert.ok(html.includes(`content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"`));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;"));
  assert.ok(!/<script/iu.test(html), "no script");
  assert.ok(!html.includes("javascript:"), "no javascript: link");
  assert.ok(!html.includes("<img"), "no element from a value");
  assert.ok(!html.includes("evil.example"));
});

test("the dashboard has no script and links only to the three hosts, each with noopener noreferrer", () => {
  const html = dashboard(reportFacts(GOOD_NIGHT, "UTC", { links: LINKS }));
  assert.ok(!/<script/iu.test(html));
  const hrefs = [...html.matchAll(/href="([^"]*)"/gu)].map(([, url]) => url ?? "");
  assert.ok(hrefs.length >= 3, hrefs.join("\n"));
  for (const url of hrefs) assert.match(url, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/|rules\.sonarsource\.com\/)/u);
  assert.equal([...html.matchAll(/<a /gu)].length, [...html.matchAll(/rel="noopener noreferrer"/gu)].length);
  assert.ok(!/(src|url)\s*[=(]\s*["']?https?:/iu.test(html), "no request of any kind");
  assert.ok(html.includes("node dist/src/main.js verify-log") && html.includes("ab".repeat(32)));
});

test("the timeline holds the start, merges, parks, critical lines, restarts, waits, outages and the stop, in time order", () => {
  const events = [
    line("00:00", "crew.start", "new run"),
    line("00:05", "round.wait", "", { until: "2026-12-17T00:08:00.000Z" }),
    ...merged("A", "00:10", 7),
    line("00:15", "job.state", "PARKED(gate_not_ok)", { ...WHERE, state: "PARKED", park: "gate_not_ok" }, "B"),
    line("00:20", "model.unavailable", "", { since: "2026-12-17T00:20:00.000Z" }, null, true),
    line("00:30", "model.reachable", "", { until: "2026-12-17T00:30:00.000Z" }),
    line("00:41", "crew.start", CONTINUED_RUN, { stopped_at: "2026-12-17T00:40:00.000Z", crashed: true }),
    line("00:42", "crew.resumed", "", { step: "review", number: 4, of: 6 }),
    line("01:00", "crew.stop", "window_closed"),
  ];
  const points = reportFacts(events, "UTC").timeline.map(({ ms, kind, label, endMs, pr }) => ({ at: new Date(ms).toISOString().slice(11, 16), kind, label, ...(endMs === undefined ? {} : { to: new Date(endMs).toISOString().slice(11, 16) }), ...(pr === undefined ? {} : { pr }) }));
  assert.deepEqual(points, [
    { at: "00:00", kind: "start", label: "start" },
    { at: "00:05", kind: "wait", label: "waiting for pacing or a used-up limit", to: "00:08" },
    { at: "00:10", kind: "merge", label: "PR 7", pr: 7 },
    { at: "00:15", kind: "park", label: "PARKED(gate_not_ok) python:S1481" },
    { at: "00:20", kind: "critical", label: "model.unavailable " },
    { at: "00:20", kind: "outage", label: "model unreachable", to: "00:30" },
    { at: "00:42", kind: "restart", label: "picked up from step 4 of 6" },
    { at: "01:00", kind: "stop", label: "stop: window_closed" },
  ]);
});

const slackBody = (facts: ReportFacts): Received["body"] =>
  JSON.parse(buildBlocks({ kind: "morning_report", content: reportContent(facts, "window_closed", "2026-12-17/morning-report-night-1.md"), runId: "night-1", time: "2026-12-17T01:00:00.000Z" }, createMask())) as Received["body"];

const slackLines = (body: Received["body"]): string[] => blocksOf({ body }).flatMap(({ text }) => (text?.text ?? "").split("\n"));

test("Slack never cuts Needs you, and names the dashboard file", () => {
  const held = Array.from({ length: 30 }, (_, index) =>
    line("00:05", "job.state", "HELD_FOR_PERSON(policy)", { ...WHERE, state: "HELD_FOR_PERSON", held: "policy", kind: `kind${index}`, pr: 100 + index }, `H${index}`),
  );
  const parked = Array.from({ length: 400 }, (_, index) =>
    line("00:06", "job.state", "PARKED(gate_not_ok)", { file: `arrow/m_${index}.py`, rule: `python:S${index}`, state: "PARKED", park: "gate_not_ok", note: `reason ${index} ${"z".repeat(100)}` }, `P${index}`),
  );
  const facts = reportFacts([line("00:00", "crew.start", "new run"), ...held, ...parked, line("01:00", "crew.stop", "window_closed")], "UTC", { links: LINKS });
  const body = slackBody(facts);
  const shown = slackLines(body);
  assert.ok(JSON.stringify(body).includes("[cut]"), "the message had to be cut");
  for (let index = 0; index < 30; index += 1) assert.ok(shown.some((text) => text.includes(`pull request ${100 + index}`)), `needs-you item ${index}`);
  assert.ok(shown.indexOf("*Needs you*") < shown.indexOf("*What went wrong*"));
  assert.ok(shown.includes("The dashboard of this night: runs/2026-12-17/morning-report-night-1.html"), shown.join("\n"));
  assert.ok((body.attachments?.[0]?.blocks.length ?? 99) <= 20);
});

test("Slack carries pull request links built from checked values, and a crafted file or rule cannot add a link or a mention", () => {
  const crafted = [
    line("00:00", "crew.start", "new run"),
    line("00:10", "step.done", "merge: passed", { step: "merge", merged_sha: SHA }, "A"),
    line("00:10", "job.state", "MERGED", { file: "a.py <https://evil.example|click> <!channel>", rule: "python:S1<@U123>|x", issue: "AZ-1", state: "MERGED", pr: 7 }, "A"),
    line("01:00", "crew.stop", "window_closed"),
  ];
  const json = JSON.stringify(slackBody(reportFacts(crafted, "UTC", { links: LINKS })));
  assert.ok(!json.includes("<!channel>") && !json.includes("<@U123>") && !json.includes("<https://evil"), json);
  const links = [...json.matchAll(/<(https:[^|>]*)\|/gu)].map(([, url]) => url ?? "");
  assert.ok(links.includes("https://github.com/owner/fork/pull/7"), json);
  for (const url of links) assert.match(url, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/)/u);
  assert.equal(slackLink({ label: "x", url: "https://evil.example/" }, createMask()), "");
  assert.equal(slackLink({ label: "x", url: "javascript:alert(1)" }, createMask()), "");
  assert.equal(slackLink({ label: "PR|<!here>", url: "https://github.com/owner/fork/pull/7" }, createMask()), "<https://github.com/owner/fork/pull/7|PR&lt;!here&gt;>");
});
