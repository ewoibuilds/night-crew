import assert from "node:assert/strict";
import { test } from "node:test";
import { criticalJob } from "../../src/domain/critical-jobs.js";
import { isAllowedLink, pullRequestUrl } from "../../src/domain/links.js";
import { buildBlocks, slackLink } from "../../src/notify/blocks.js";
import { reportContent } from "../../src/notify/messages.js";
import { comicPanels } from "../../src/report/comic.js";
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
    "Quiet night, nobody woken: while you slept the crew fixed 1 SonarQube issue and merged 1 pull request, no job was parked and nothing needs you urgently.",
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
  assert.match(reportFacts(critical, "UTC").headline, /^Critical first: the crew hit an unexpected error at 00:30 UTC; the crew also fixed 1 SonarQube issue/u);
  const cut = [...GOOD_NIGHT.slice(0, -1), line("00:40", "crew.stop", "operator_stop")];
  assert.match(reportFacts(cut, "UTC").headline, /^Cut short: the night stopped with operator_stop at 00:40 UTC; before that the crew fixed 1 SonarQube issue/u);
});

test("the page title is one short line per tone, at most 10 words, with the night's own figures", () => {
  const stop = GOOD_NIGHT.at(-1) as LogLine;
  const before = GOOD_NIGHT.slice(0, -1);
  const restart = (crashed: boolean): LogLine => line("00:20", "crew.start", CONTINUED_RUN, { stopped_at: "2026-12-17T00:15:00.000Z", crashed });
  const nights: [string, readonly LogLine[], string][] = [
    ["clean", GOOD_NIGHT, "Quiet night, 1 fix merged"],
    ["critical", [...before, line("00:30", "crew.incident", "unexpected error", { note: "boom" }, null, true), stop], "1 critical item needs you, 1 fix merged"],
    [
      "critical",
      [...before, line("00:30", "crew.incident", "unexpected error", { note: "boom" }, null, true), line("00:35", "crew.incident", "unexpected error", { note: "bang" }, null, true), stop],
      "2 critical items need you, 1 fix merged",
    ],
    ["cut_short", [...before, line("00:40", "crew.stop", "operator_stop")], "Cut short at 00:40 UTC, 1 fix merged"],
    ["cut_short", before, "Cut short, 1 fix merged"],
    ["did_nothing", [line("00:00", "crew.start", "new run"), stop], "Nothing merged tonight"],
    ["recovered", [...before, restart(true), stop], "Crashed and recovered, 1 fix merged"],
    ["recovered", [...before, restart(false), stop], "Stopped and recovered"],
    ["rough", [...before, line("00:30", "log.repaired", "repaired"), stop], "Rough night, 1 fix merged"],
  ];
  for (const [tone, events, title] of nights) {
    const facts = reportFacts(events, "UTC", { links: LINKS });
    assert.equal(facts.tone, tone, title);
    assert.equal(facts.title, title);
    assert.ok(!/[\n;]/u.test(title) && title.split(" ").length <= 10, title);
    const merged = /(\d+) fix(?:es)? merged/u.exec(title)?.[1];
    if (merged !== undefined) assert.equal(Number(merged), facts.fixed, title);
    const critical = /^(\d+) critical/u.exec(title)?.[1];
    if (critical !== undefined) assert.equal(Number(critical), facts.critical, title);
  }
  const many = [...before, ...merged("B", "00:20", 8), ...merged("C", "00:30", 9), stop];
  assert.equal(reportFacts(many, "UTC").title, "Quiet night, 3 fixes merged");
});

test("the night page shows the short title in the display size and the full headline under it as the lead", () => {
  const facts = reportFacts(GOOD_NIGHT, "UTC", { links: LINKS });
  const html = buildDashboard(facts, { timeZone: "UTC", links: LINKS, mask: createMask(), markdownFile: "x/morning-report.md" });
  assert.ok(html.includes(`<p class="headline">Quiet night, <span class="key">1</span> fix merged</p><p class="lead">${escapeHtml(facts.headline)}</p>`), html);
  assert.ok(buildReport(GOOD_NIGHT, "UTC").includes(facts.headline), "the Markdown report keeps the whole sentence");
  assert.ok(!buildReport(GOOD_NIGHT, "UTC").includes(facts.title ?? "none"), "and has no short title");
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
  // A job parked for a critical reason is a critical item, as the notifier sends it, so it leads with the others by time.
  assert.equal(texts[0], "Critical: A job was stopped: conflict: python:S1481 in arrow/core.py, parked because the branch conflicts with main");
  assert.equal(texts[1], "Critical: The crew hit an unexpected error at 00:05 UTC: boom");
  assert.equal(texts[2], "Held for a person, by policy, other changes are pr-only: pull request 9");
  assert.deepEqual(facts.needsYou.items[2]?.links, [{ label: "pull request 9", url: "https://github.com/owner/fork/pull/9" }]);
  assert.match(texts[3] ?? "", /^The model could not be reached at 00:02 UTC, and the log shows no recovery since/u);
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
  assert.ok(wrong.includes("Candidate 1 for an unused local variable in arrow/core.py failed: the pytest-3.14 check failed."), wrong.join("\n"));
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
  assert.ok(html.includes(`content="default-src 'none'; style-src 'self'; img-src data:; media-src 'self'"`));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;"));
  assert.ok(!/<script/iu.test(html), "no script");
  assert.ok(!html.includes("javascript:"), "no javascript: link");
  assert.ok(!html.includes("<img"), "no element from a value");
  assert.ok(!html.includes("evil.example"));
});

test("the dashboard has no script and links only to the three hosts, each with noopener noreferrer", () => {
  const page = dashboard(reportFacts(GOOD_NIGHT, "UTC", { links: LINKS }));
  // The two hrefs that are not links: the tab icon, a data: SVG, which the CSP's img-src allows, and the shared stylesheet.
  assert.equal([...page.matchAll(/<link\b/gu)].length, 2, "two link elements");
  const html = page.replace(/<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,[^"]*">/u, "").replace('<link rel="stylesheet" href="../report.css">', "");
  assert.ok(!/<link\b/u.test(html), "the link elements are the data: icon and the stylesheet");
  assert.ok(!/<script/iu.test(html));
  const all = [...html.matchAll(/href="([^"]*)"/gu)].map(([, url]) => url ?? "");
  // In-page anchors (the skip link and the section navigation) go to an id on this page, never off it.
  const anchors = all.filter((url) => url.startsWith("#"));
  for (const url of anchors) assert.ok(html.includes(` id="${url.slice(1)}"`), `${url} is a section of the page`);
  const hrefs = all.filter((url) => !url.startsWith("#"));
  assert.ok(hrefs.length >= 3, hrefs.join("\n"));
  for (const url of hrefs) assert.match(url, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/|rules\.sonarsource\.com\/)/u);
  assert.equal([...html.matchAll(/<a /gu)].length - anchors.length, [...html.matchAll(/rel="noopener noreferrer"/gu)].length);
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
    { at: "00:15", kind: "park", label: "parked because the SonarQube gate did not pass: python:S1481" },
    { at: "00:20", kind: "critical", label: "the model could not be reached" },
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

const discovered = (job: string, severity: string, where: LogLine["data"] = WHERE): LogLine =>
  line("00:01", "job.state", "DISCOVERED", { ...where, state: "DISCOVERED", from: null, severity }, job);

test("a CRITICAL issue that is not fixed is a critical item: it leads the headline and Needs you, by the notifier's own rule", () => {
  const events = [
    line("00:00", "crew.start", "new run"),
    discovered("C", "CRITICAL"),
    discovered("M", "MINOR", { ...WHERE, file: "arrow/other.py" }),
    line("00:20", "job.state", "PARKED(attempts_exhausted)", { ...WHERE, state: "PARKED", park: "attempts_exhausted" }, "C"),
    line("00:30", "job.state", "PARKED(attempts_exhausted)", { ...WHERE, file: "arrow/other.py", state: "PARKED", park: "attempts_exhausted" }, "M"),
    line("01:00", "crew.stop", "window_closed"),
  ];
  assert.deepEqual(criticalJob("PARKED", "attempts_exhausted", "CRITICAL")?.lead, "A CRITICAL issue was not fixed");
  assert.equal(criticalJob("PARKED", "attempts_exhausted", "MINOR"), undefined);
  const facts = reportFacts(events, "UTC");
  assert.equal(facts.tone, "critical");
  assert.equal(facts.critical, 1);
  assert.match(facts.headline, /^Critical first: A CRITICAL issue was not fixed for python:S1481 in arrow\/core\.py at 00:20 UTC; .* and 1 thing needs you\.$/u);
  assert.ok(!facts.headline.includes("nothing needs you"));
  assert.equal(facts.needsYou.items[0]?.text, "Critical: A CRITICAL issue was not fixed: python:S1481 in arrow/core.py, parked because every candidate failed");
  assert.equal(facts.needsYou.items.length, 1, "the MINOR one is only in what went wrong");
});

test("CRITICAL issues skipped by our rule table are one skipped line, never Needs you or the headline; an over-limit one still leads", () => {
  const locales = { ...WHERE, rule: "python:S1192", file: "arrow/locales.py" };
  const skipped = Array.from({ length: 12 }, (_, index) => [
    discovered(`P${index}`, "CRITICAL", locales),
    line("00:02", "job.state", "SKIPPED", { ...locales, state: "SKIPPED", severity: "CRITICAL", mode: "skip", note: "python:S1192 is skipped by policy" }, `P${index}`),
  ]).flat();
  const quietNight = [line("00:00", "crew.start", "new run"), ...skipped, ...merged("A", "00:10", 7), line("01:00", "crew.stop", "window_closed")];
  assert.equal(criticalJob("SKIPPED", null, "CRITICAL", "skip"), undefined);
  assert.equal(criticalJob("SKIPPED", null, "CRITICAL", "automerge")?.kind, "over_limits");
  const expected = "Left alone on purpose: 12 critical issues skipped by our rule table (python:S1192 in arrow/locales.py).";
  const quiet = reportFacts(quietNight, "UTC", { links: LINKS });
  assert.equal(quiet.critical, 0);
  assert.notEqual(quiet.tone, "critical");
  assert.deepEqual(quiet.needsYou, { empty: true, items: [{ text: "Nothing needs you. Go get coffee." }] });
  assert.ok(!/critical|S1192|locales/iu.test(quiet.headline), quiet.headline);
  assert.deepEqual(quiet.alsoHappened, [expected]);
  assert.ok(buildReport(quietNight, "UTC").includes(`- ${expected}`), "the Markdown report");
  const well = slackLines(slackBody(quiet));
  assert.ok(well.includes(`• ${expected}`), well.join("\n"));
  assert.ok(!well.slice(well.indexOf("*Needs you*"), well.indexOf("*What went wrong*")).some((text) => text.includes("S1192")), "never under Needs you");
  assert.ok(dashboard(quiet).includes(`<li>${expected}</li>`), "the night page");

  const risky = { ...WHERE, file: "arrow/risky.py" };
  const overLimit = [discovered("R", "CRITICAL", risky), line("00:03", "job.state", "SKIPPED", { ...risky, state: "SKIPPED", severity: "CRITICAL", mode: "automerge", note: "risk 9 is over the limit of 6" }, "R")];
  const loud = reportFacts([...quietNight.slice(0, -1), ...overLimit, line("01:00", "crew.stop", "window_closed")], "UTC");
  assert.equal(loud.critical, 1);
  assert.match(loud.headline, /^Critical first: A CRITICAL issue is over the limits for python:S1481 in arrow\/risky\.py at 00:03 UTC; /u);
  assert.equal(loud.needsYou.items.length, 1);
  assert.ok(!loud.needsYou.items.some(({ text }) => text.includes("S1192")), JSON.stringify(loud.needsYou));
  assert.equal(loud.alsoHappened[0], expected);
});

test("what went wrong folds a job's failed candidates into one line, names a streak, and holds no skip and no raw state", () => {
  const fail = (job: string, time: string, candidate: number): LogLine =>
    line(time, "step.done", "decide: passed", { step: "decide", candidate, candidate_failed: "the Fixer ended with exit code 1" }, job);
  const events = [
    line("00:00", "crew.start", "new run"),
    line("00:01", "job.state", "LEASED", { ...WHERE, state: "LEASED" }, "A"),
    line("00:01", "job.state", "LEASED", { ...WHERE, file: "arrow/b.py", state: "LEASED" }, "B"),
    fail("A", "00:05", 1),
    fail("A", "00:10", 2),
    fail("B", "00:20", 1),
    line("00:21", "job.state", "PARKED(attempts_exhausted)", { ...WHERE, state: "PARKED", park: "attempts_exhausted" }, "A"),
    line("00:22", "job.state", "SKIPPED", { ...WHERE, file: "arrow/c.py", state: "SKIPPED", note: "by policy" }, "S"),
    line("00:23", "job.state", "SUPERSEDED", { ...WHERE, file: "arrow/d.py", state: "SUPERSEDED" }, "T"),
    line("01:00", "crew.stop", "window_closed"),
  ];
  const facts = reportFacts(events, "UTC");
  const wrong = facts.wentWrong.items.map(({ text }) => text);
  assert.ok(wrong.includes("Candidates 1 and 2 for an unused local variable in arrow/core.py failed: the Fixer ended with exit code 1."), wrong.join("\n"));
  assert.ok(wrong.includes("Candidate 1 for an unused local variable in arrow/b.py failed: the Fixer ended with exit code 1."), wrong.join("\n"));
  assert.ok(wrong.includes("3 candidates in a row ended with exit code 1 between 00:05 and 00:20 UTC: check the model sign-in."), wrong.join("\n"));
  assert.ok(wrong.includes("python:S1481 in arrow/core.py parked because every candidate failed"), wrong.join("\n"));
  assert.ok(!wrong.some((text) => /skipped|superseded|PARKED|SKIPPED/u.test(text)), wrong.join("\n"));
  assert.deepEqual(facts.alsoHappened, [
    "Left alone on purpose: 1 job skipped by policy or over the limits, in 1 file (arrow/c.py), rules python:S1481.",
    "Left alone on purpose: 1 job superseded by newer work on the same issue, in 1 file (arrow/d.py), rules python:S1481.",
  ]);
  const twoOnly = events.filter(({ job_id: job, event }) => !(job === "B" && event === "step.done"));
  assert.ok(!reportFacts(twoOnly, "UTC").wentWrong.items.some(({ text }) => text.includes("in a row")), "two failures are no streak");
  assert.ok(!facts.wentWell.items.some(({ text }) => text.startsWith("Behaviour check")), "the behaviour line is in Night health");
  assert.match(buildReport(events, "UTC"), /## 6\. Night health\n[\s\S]*Behaviour check: /u);
});

test("the night page: a dated title, short tiles, an HTML legend, a scrolling strip, one chip per section and plain table words", () => {
  const spend = line("00:30", "step.done", "fix: passed", { step: "fix", runs: 30, tokens: 9000, runs_without_tokens: 8, usd_micros: 2_810_000, runs_without_usd: 8 }, "A");
  const events = [
    ...GOOD_NIGHT.slice(0, -1),
    spend,
    line("00:40", "job.state", "SKIPPED", { ...WHERE, file: "arrow/c.py", state: "SKIPPED" }, "S"),
    line("00:45", "job.state", "PARKED(gate_not_ok)", { ...WHERE, state: "PARKED", park: "gate_not_ok" }, "P"),
    line("08:00", "crew.stop", "window_closed"),
  ];
  const html = dashboard(reportFacts(events, "UTC", { links: LINKS }));
  assert.match(html, /<h1>Ewoibuilds Night Crew, night of 17 Dec 2026<\/h1><p class="sub">Run <code>night-1<\/code>/u);
  assert.ok(html.includes("<title>Ewoibuilds Night Crew, night of 17 Dec 2026</title>"), "the page title is the dated name");
  assert.match(html, /<div class="label">Cost<\/div><div class="value">\$2\.81<\/div><div class="note">API prices, 22 of 30 runs counted<\/div>/u);
  assert.match(html, /<div class="label">Time on jobs<\/div><div class="value">([0-9.]+) h working<\/div><div class="note">8\.0 h window, \1 h working<\/div>/u);
  assert.match(html, /<ul class="legend"><li>.*merged<\/li>.*model unreachable<\/li>.*restart<\/li>/u);
  assert.match(html, /<div class="scroll"><svg class="wide"/u);
  assert.ok(!/<text[^>]*>model unreachable/u.test(html), "no legend word floats inside the strip");
  assert.ok(!html.includes("WRONG") && !html.includes("PARKED(") && !html.includes("SKIPPED"), "no state names in capitals");
  assert.match(html, /<h3>What went wrong<span class="chip warning">/u);
  assert.match(html, /<h3>Also happened<\/h3><ul><li>Left alone on purpose: 1 job skipped/u);
  assert.ok(!html.includes('<th scope="col">Line</th>'), "no line column when no row has a line");
  assert.match(html, /<a href="https:\/\/sonarcloud\.io\/[^"]*" rel="noopener noreferrer" title="AZ-1">issue<\/a>/u);
  assert.ok(html.includes("<td>no check ran</td>"));
  assert.ok(html.includes("8 runs had no token count: listed in the Markdown report."));
  const merges = Array.from({ length: 6 }, (_, index) => merged(`M${index}`, `00:1${index}`, 20 + index)).flat();
  const crowded = dashboard(reportFacts([...GOOD_NIGHT.slice(0, 2), ...merges, line("08:00", "crew.stop", "window_closed")], "UTC", { links: LINKS }));
  const shown = [...crowded.matchAll(/<text [^>]*aria-hidden="true">PR (\d+)<\/text>/gu)].length;
  assert.ok(shown >= 1 && shown < 6, `close labels are skipped (${shown} shown)`);
  assert.equal([...crowded.matchAll(/<title>[^<]*merged: PR \d+<\/title>/gu)].length, 6, "every merge keeps its title");
});

test("the night page's Behaviour cell shows the Breaker's notes after the verdict, filtered", () => {
  const withBreak = (notes: string): LogLine[] => [
    ...GOOD_NIGHT.slice(0, 2),
    line("00:09", "step.done", "break: passed", { step: "break", behaviour: "not_covered", checks: "behaviour", check_ms: "5", behaviour_notes: notes }, "A"),
    ...GOOD_NIGHT.slice(2),
  ];
  const facts = reportFacts(withBreak("no library code changed: the change touches only tests"), "UTC", { links: LINKS });
  assert.equal(facts.changes[0]?.behaviourNote, "no library code changed: the change touches only tests");
  assert.ok(dashboard(facts).includes('<td>not covered <span class="muted">no library code changed: the change touches only tests</span></td>'));
  const held = reportFacts(withBreak("the base's tests pass against the change and ran 1 of its 1 changed library line."), "UTC", { links: LINKS });
  assert.equal(held.changes[0]?.behaviourNote, "the base's tests pass against the change and ran 1 of its 1 changed library line");
  for (const notes of ["see https://example.invalid", "<script>x</script>", "y".repeat(161), "run A failed in /home/me/arrow"]) {
    const hostile = reportFacts(withBreak(notes), "UTC", { links: LINKS });
    assert.equal(hostile.changes[0]?.behaviourNote, undefined, notes);
    assert.ok(dashboard(hostile).includes("<td>not covered</td>"), notes);
  }
});

test("the headline says fixed only when SonarQube agrees, else merged with what SonarQube shows", () => {
  const night = (before: number | undefined, after: number | undefined, count: number): LogLine[] => [
    line("00:00", "crew.start", "new run"),
    ...(before === undefined ? [] : [line("00:01", "sonar.count", "open", { when: "before", open: before, round: 1 })]),
    ...Array.from({ length: count }, (_, index) => merged(`M${index}`, `00:1${index}`, 30 + index)).flat(),
    ...(after === undefined ? [] : [line("00:50", "sonar.count", "open", { when: "after", open: after })]),
    line("01:00", "crew.stop", "window_closed"),
  ];
  // The real night: five merges, 164 open before and 160 after.
  const real = reportFacts(night(164, 160, 5), "UTC");
  assert.equal(
    real.headline,
    "Quiet night, nobody woken: while you slept the crew merged 5 fixes, and SonarQube shows 4 fewer open issues, no job was parked and nothing needs you urgently.",
  );
  assert.ok(!real.headline.includes(";"), "the headline is one sentence with no semicolon");
  assert.ok(!real.headline.includes("fixed 5"), real.headline);
  assert.ok(!buildReport(night(164, 160, 5), "UTC").includes("fixed 5"));
  const end = comicPanels(real, { timeZone: "UTC" }).at(-1);
  assert.ok((end?.words ?? "").includes("5 fixes merged, 0 parked"), end?.words);
  const agreed = reportFacts(night(164, 159, 5), "UTC");
  assert.ok(agreed.headline.includes("the crew fixed 5 SonarQube issues and merged 5 pull requests"), agreed.headline);
  assert.ok((comicPanels(agreed, { timeZone: "UTC" }).at(-1)?.words ?? "").includes("5 fixed, 5 merged, 0 parked"));
  const unread = reportFacts(night(164, undefined, 2), "UTC");
  assert.ok(unread.headline.includes("the crew merged 2 fixes, and the after count was not read, no job was parked and"), unread.headline);
  assert.ok(!unread.headline.includes(";"), unread.headline);
  assert.equal(unread.glance.find(({ label }) => label === "Fixes merged")?.value, "2");
});

test("sign-offs count only steps that ran: a skipped step is never work done, in the report, the page and the voice note", () => {
  const step = (index: number, name: string, result: string, data: LogLine["data"] = {}): LogLine =>
    line("00:20", "step.done", `${name}: ${result}`, { step: name, ...data }, `J${index}`);
  const results = (counts: Readonly<Record<string, number>>): string[] => Object.entries(counts).flatMap(([result, count]) => Array.from({ length: count }, () => result));
  // The real night: 40 fix steps (10 passed, 27 failed, 3 parked) and 37 review steps (3 passed, 3 failed, 1 parked, 30 skipped).
  const fixes = results({ passed: 10, failed: 27, parked: 3, skipped: 2 }).map((result, index) => step(index, "fix", result));
  const reviews = results({ passed: 3, failed: 3, parked: 1, skipped: 30 }).map((result, index) => step(index, "review", result));
  const decides = Array.from({ length: 35 }, (_, index) => step(index, "decide", "passed"));
  const gates = results({ passed: 3, failed: 1, skipped: 6 }).map((result, index) => step(index, "gate", result, { sha: `${String(index).padStart(2, "0")}${SHA.slice(2)}` }));
  const events = [
    line("00:00", "crew.start", "new run"),
    ...fixes,
    ...reviews,
    ...decides,
    ...gates,
    step(0, "gate", "skipped"),
    step(0, "begin_attempt", "skipped"),
    step(1, "begin_attempt", "passed"),
    line("00:30", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 7 }, "J0"),
    line("00:31", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 8 }, "J1"),
    line("00:32", "job.state", "HELD_FOR_PERSON", { ...WHERE, state: "HELD_FOR_PERSON", pr: 9, held: "policy", kind: "library" }, "J2"),
    line("01:00", "crew.stop", "window_closed"),
  ];
  const facts = reportFacts(events, "UTC");
  const fixer = "Fixer (Tirion): 40 attempts, 3 candidates passed every check.";
  const reviewer = "Reviewer (Tirion, read-only): reviewed 7 candidates, refused 3 fixes and stands by all of them.";
  const verifier = "Verifier: read the SonarQube gate on 4 exact commits.";
  assert.deepEqual(facts.signOffs.filter((text) => /^(Fixer|Reviewer|Verifier)/u.test(text)), [fixer, reviewer, verifier]);
  const report = buildReport(events, "UTC");
  for (const text of [fixer, reviewer, verifier]) assert.ok(report.includes(`- ${text}`), text);
  assert.ok(!/reviewed 37|35 candidates|42 attempts/u.test(report), "no skipped step and no decide line is counted");
  const page = dashboard(facts);
  assert.ok(page.includes(fixer) && page.includes("reviewed 7 candidates, refused 3 fixes"));
  const [score] = facts.charts.ruleScores;
  assert.deepEqual(score && { attempts: score.attempts, passed: score.passed, gateFails: score.gateFails }, { attempts: 1, passed: 3, gateFails: 0 }, "the scorecard counts the same way");
});

test("the Breaker's sign-off counts only behaviour checks that ran, and claims none when every one was not run", () => {
  const breaks = (verdicts: readonly (string | undefined)[]): LogLine[] => [
    line("00:00", "crew.start", "new run"),
    ...verdicts.map((behaviour, index) =>
      line("00:10", "step.done", "break: passed", { step: "break", ...(behaviour === undefined ? {} : { behaviour }) }, `J${index}`),
    ),
    line("01:00", "crew.stop", "window_closed"),
  ];
  const breakerOf = (verdicts: readonly (string | undefined)[]): string[] =>
    reportFacts(breaks(verdicts), "UTC").signOffs.filter((text) => text.startsWith("Breaker:"));
  assert.deepEqual(breakerOf(["not_run", "not_run", "not_run"]), ["Breaker: no behaviour check ran for 3 candidates, and the report claims none."]);
  assert.deepEqual(breakerOf(["not_run", undefined]), ["Breaker: no behaviour check ran for 2 candidates, and the report claims none."]);
  assert.deepEqual(breakerOf(["held", "not_run", "not_covered"]), ["Breaker: ran the base's tests against the change for 2 candidates."]);
  assert.deepEqual(breakerOf(["broken", "held"]), ["Breaker: ran the base's tests against the change for 2 candidates; 1 broke a base test that passed before, and failed."]);
  assert.deepEqual(reportFacts(breaks(["broken", "held", "not_run"]), "UTC").behaviour, { held: 1, broken: 1, not_covered: 0, not_run: 1 }, "the night page counts each verdict");
  assert.deepEqual(breakerOf([]), [], "no break step, no Breaker line");
  assert.match(buildReport(breaks(["not_run"]), "UTC"), /\n- Breaker: no behaviour check ran for 1 candidate, and the report claims none\.\n/u);
});
