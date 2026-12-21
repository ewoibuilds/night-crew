import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteSwitches } from "../../src/process/switches.js";
import { buildDashboard } from "../../src/report/dashboard.js";
import { buildReport, reportFacts } from "../../src/report/morning-report.js";
import { PAGE_CSS } from "../../src/report/html.js";
import { closingLine, criticalBody, criticalTitle, SUGGEST } from "../../src/report/night-charts.js";
import { SWITCH_COMMANDS } from "../../src/report/switches.js";
import { createMask } from "../../src/runlog/mask.js";
import type { EventFacts } from "../../src/runlog/journal.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { cleanNight, NightLog, restartNight, roughNight, S1481, signInNight } from "../support/night-logs.js";

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };
const charts = (lines: readonly LogLine[]) => reportFacts(lines, "UTC", { links: LINKS }).charts;

test("lanes: one per role that wrote that night, in pipeline order, with each job's handoffs", () => {
  const { lanes, handoffs } = charts(cleanNight());
  assert.deepEqual(lanes.map(({ role }) => role), ["scout", "planner", "fixer", "verifier", "breaker", "reviewer", "supervisor"]);
  const fixer = lanes.find(({ role }) => role === "fixer");
  assert.equal(fixer?.spans.length, 3);
  assert.deepEqual(fixer?.spans[0] && { job: fixer.spans[0].job, rule: fixer.spans[0].rule, result: fixer.spans[0].result }, { job: "A", rule: "python:S1481", result: "fix passed" });
  const path = handoffs.filter(({ job }) => job === "A").map(({ from, to }) => `${from}>${to}`);
  assert.deepEqual(path, ["scout>planner", "planner>supervisor", "supervisor>fixer", "fixer>verifier", "verifier>breaker", "breaker>reviewer", "reviewer>supervisor", "supervisor>verifier", "verifier>supervisor"]);
  for (const { fromMs, toMs } of handoffs) assert.ok(fromMs <= toMs);
  const supervisor = lanes.find(({ role }) => role === "supervisor");
  assert.equal(supervisor?.spans.filter(({ job }) => job === "A").at(-1)?.result, "merged");
});

test("with agent.handoff lines, the role handed the job holds it until the next handoff", () => {
  const where = S1481("arrow/a.py");
  const handoff = (night: NightLog, minutes: number, from: string, to: string, reason: string): NightLog =>
    night.add(minutes, from, "agent.handoff", reason, { from, to, reason, attempt_id: null }, "J");
  const night = new NightLog("run-handoffs", "2026-12-15T21:00:00.000Z").add(0, "supervisor", "crew.start", "new run");
  night.state(1, "scout", "J", where, "DISCOVERED").state(2, "planner", "J", where, "PLANNED");
  handoff(night, 3, "planner", "supervisor", "planned");
  night.state(4, "supervisor", "J", where, "LEASED", { from: "PLANNED" });
  handoff(night, 5, "supervisor", "fixer", "attempt_started");
  night.step(10, "fixer", "J", "fix", "passed");
  handoff(night, 10, "fixer", "verifier", "candidate_ready");
  night.add(15, "supervisor", "intent.written", "push", {}, "J");
  night.step(20, "verifier", "J", "verify", "passed");
  handoff(night, 20, "verifier", "supervisor", "checks_passed");
  night.state(25, "supervisor", "J", where, "MERGED", { pr: 1 });
  const { lanes, handoffs } = charts(night.lines);
  const start = Date.parse(night.start);
  const minutes = (ms: number): number => (ms - start) / 60_000;
  assert.deepEqual(handoffs.map(({ from, to }) => `${from}>${to}`), ["scout>planner", "planner>supervisor", "supervisor>fixer", "fixer>verifier", "verifier>supervisor"]);
  const spansOf = (role: string) => (lanes.find((lane) => lane.role === role)?.spans ?? []).map(({ from, to, result }) => [minutes(from), minutes(to), result]);
  assert.deepEqual(spansOf("fixer"), [[5, 10, "fix passed"]]);
  assert.deepEqual(spansOf("verifier"), [[10, 20, "verify passed"]], "a supervisor line while the Verifier holds the job does not take it");
  assert.deepEqual(spansOf("supervisor").at(-1), [20, 25, "merged"]);
  assert.deepEqual(
    charts(night.lines).handoffPairs.map(({ from, to, count }) => `${from}>${to} ${count}`),
    ["planner>supervisor 1", "fixer>verifier 1", "verifier>supervisor 1", "supervisor>fixer 1"],
    "only recorded handoffs count, by pair",
  );
  const pairs = sectionOf(page(night.lines), "Handoffs by pair");
  assert.match(pairs, /<td>fixer to verifier<\/td><td class="num">1<\/td>/u);
  assert.match(pairs, /4 handoffs through the Omega mailbox tonight\./u);
  assert.match(sectionOf(page(cleanNight()), "Handoffs by pair"), /No handoff was recorded\./u, "an older log has no recorded handoff");
});

test("lanes go on after a restart line, and no span crosses it", () => {
  const lines = restartNight();
  const restart = Date.parse(lines.find(({ event, result }) => event === "crew.start" && result === "continued run")?.time ?? "");
  const { lanes, handoffs } = charts(lines);
  const fixer = lanes.find(({ role }) => role === "fixer")?.spans ?? [];
  assert.equal(fixer.length, 2, "the fix before the crash and the fix after it");
  assert.ok(fixer.every(({ from, to }) => to < restart || from > restart));
  assert.ok(fixer.some(({ from }) => from > restart));
  assert.ok(!handoffs.some(({ fromMs, toMs }) => fromMs < restart && toMs > restart), "nothing is handed across the restart");
  assert.ok(lanes.find(({ role }) => role === "reviewer")?.spans.some(({ from }) => from > restart));
});

test("outcomes count how each job ended, and parks by reason, most first", () => {
  const { outcomes } = charts(roughNight());
  assert.deepEqual({ ...outcomes, parkedBy: undefined }, { merged: 1, held: 1, parked: 3, skipped: 0, superseded: 0, alreadyHadPr: 0, open: 0, parkedBy: undefined });
  assert.deepEqual(outcomes.parkedBy.map(({ reason, count, group }) => [reason, count, group]), [
    ["attempts_exhausted", 2, "model"],
    ["review_undecided", 1, "review"],
  ]);
  assert.equal(outcomes.parkedBy[0]?.words, "every candidate failed");
});

test("the rule scorecard counts jobs, attempts, passes, merges, parks, refusals and gate fails per rule", () => {
  const scores = charts(roughNight()).ruleScores;
  const byRule = new Map(scores.map((score) => [score.rule, score]));
  assert.deepEqual(byRule.get("python:S125"), {
    rule: "python:S125",
    words: "commented-out code",
    jobs: 2,
    skipped: 0,
    skippedByPolicy: 0,
    attempts: 2,
    passed: 0,
    merged: 0,
    parked: 2,
    refusals: 0,
    gateFails: 0,
    successRate: 0,
  });
  assert.equal(byRule.get("python:S3776")?.refusals, 2);
  assert.deepEqual(byRule.get("python:S1481") && { jobs: byRule.get("python:S1481")?.jobs, merged: byRule.get("python:S1481")?.merged, rate: byRule.get("python:S1481")?.successRate }, { jobs: 2, merged: 1, rate: 0.5 });
  assert.equal(charts(cleanNight()).ruleScores[0]?.successRate, 1);
});

test("rule suggestions fire at their thresholds and not below, and only suggest", () => {
  const rough = charts(roughNight()).suggestions;
  assert.deepEqual(rough.map(({ kind, rule, file }) => [kind, rule, file]), [
    ["pr_only", "python:S125", "arrow/parser.py"],
    ["person_reads", "python:S3776", undefined],
  ]);
  for (const { text } of rough) assert.match(text, /the table in src\/config\/autonomy\.ts decides\)$/u);
  assert.deepEqual(charts(cleanNight()).suggestions.map(({ kind, rule }) => [kind, rule]), [["keep", "python:S1481"]]);

  const below = new NightLog("run-below", "2026-12-18T21:00:00.000Z");
  below.add(0, "supervisor", "crew.start", "new run");
  below.job(10, "P1", { rule: "python:S125", file: "arrow/parser.py" }, { kind: "parked" });
  below.job(50, "P2", { rule: "python:S125", file: "arrow/other.py" }, { kind: "parked" });
  below.job(90, "R", { rule: "python:S3776", file: "arrow/arrow.py" }, { kind: "parked", park: "review_undecided", refusals: SUGGEST.refusals - 1 });
  below.job(130, "A", S1481("arrow/a.py"), { kind: "merged", pr: 1 });
  below.job(170, "B", S1481("arrow/b.py"), { kind: "merged", pr: 2 });
  below.add(480, "supervisor", "crew.stop", "window_closed");
  assert.deepEqual(charts(below.lines).suggestions, [], "one park per file, one refusal and two merges suggest nothing");
});

test("flags: most urgent first, in fixed words, and one good flag on a night with nothing to decide", () => {
  const rough = charts(roughNight()).flags;
  assert.deepEqual(rough.map(({ level }) => level), ["serious", "serious", "warning", "warning", "warning", "warning"]);
  assert.deepEqual(rough[0], {
    level: "serious",
    title: "Pull request 21 waits for you",
    why: "python:S1481 in arrow/h.py: by policy, library changes are pr-only",
    suggestion: "review it and merge or close it",
    link: { label: "pull request 21", url: "https://github.com/owner/fork/pull/21" },
    need: rough[0]?.need,
  });
  assert.match(rough[0]?.need ?? "", /^Held for a person, /u, "the first flag of a Needs-you line names it");
  assert.equal(rough[1]?.suggestion, "sign in again before tonight's start");
  assert.ok(rough.some(({ title, suggestion }) => title === "A rule keeps parking in one file" && suggestion.startsWith("suggest pr-only for python:S125 in arrow/parser.py")));
  assert.deepEqual(charts(cleanNight()).flags, [
    { level: "good", title: "Nothing needs you. Go get coffee.", why: "no critical line, no held pull request, no park for a person and no open outage", suggestion: "nothing to do" },
  ]);
  const critical = [...cleanNight().slice(0, -1), ...roughNight().slice(5, 6)];
  critical.push({ ...(cleanNight().at(-1) as LogLine), result: "fatal" });
  const flags = charts(critical).flags;
  assert.equal(flags[0]?.level, "critical");
  assert.ok(flags.some(({ title }) => title === "The crew stopped early"));
});

/** Two held pull requests, the higher number first in the log. */
function twoHeldNight(held = "policy"): LogLine[] {
  const night = new NightLog("run-held", "2026-12-16T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  night.job(10, "H2", S1481("arrow/a.py"), { kind: "held", pr: 32 });
  night.job(60, "H1", { rule: "python:S125", file: "arrow/b.py" }, { kind: "held", pr: 31 });
  night.job(120, "M", S1481("arrow/m.py"), { kind: "merged", pr: 33 });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night.lines.map((found) => (found.data?.["state"] === "HELD_FOR_PERSON" ? { ...found, data: { ...found.data, held } } : found));
}

test("two held pull requests are one grouped flag with one link each, in pull-request order; one keeps its own flag", () => {
  const flags = charts(twoHeldNight()).flags;
  const held = flags.filter(({ title }) => /pull requests? .*wait/iu.test(title));
  assert.equal(held.length, 1);
  assert.deepEqual(held[0], {
    level: "serious",
    title: "2 pull requests wait for you",
    why: "by policy these changes are pr-only",
    suggestion: "review each one and merge or close it",
    links: [
      { label: "pull request 31: python:S125 in arrow/b.py", url: "https://github.com/owner/fork/pull/31" },
      { label: "pull request 32: python:S1481 in arrow/a.py", url: "https://github.com/owner/fork/pull/32" },
    ],
    need: held[0]?.need,
  });
  assert.match(held[0]?.need ?? "", /^Held for a person, /u);
  assert.equal(charts(twoHeldNight("switch")).flags.find(({ title }) => title === "2 pull requests wait for you")?.why, "merges were switched off");
  const facts = reportFacts(twoHeldNight(), "UTC", { links: LINKS });
  assert.equal(closingLine(facts), "One thing to check: 2 pull requests wait for you.", "the flags to check name the grouped card");

  const panel = sectionOf(page(twoHeldNight()), "Decide this morning");
  assert.match(panel, /<ul class="links"><li><a href="https:\/\/github\.com\/owner\/fork\/pull\/31" [^>]*>pull request 31: python:S125 in arrow\/b\.py<\/a><\/li><li><a href="https:\/\/github\.com\/owner\/fork\/pull\/32" [^>]*>pull request 32: python:S1481 in arrow\/a\.py<\/a><\/li><\/ul>/u);
  assert.equal([...panel.matchAll(/pull\/31"/gu)].length, 1, "the Needs-you line does not repeat a listed link");

  const one = charts(roughNight()).flags.filter(({ title }) => /waits? for you/u.test(title));
  assert.deepEqual(one.map(({ title, links }) => [title, links]), [["Pull request 21 waits for you", undefined]]);
});

test("a critical card is named by its item: cut at the first colon and at 60 characters on a word", () => {
  assert.equal(criticalTitle("Critical: A job was stopped: unexplained for python:S1135 in arrow/api.py at 12:04 EAT"), "A job was stopped");
  assert.equal(criticalTitle("Critical: A CRITICAL issue was not fixed: python:S1481 in arrow/core.py, parked"), "A CRITICAL issue was not fixed");
  const long = criticalTitle("Critical: The Watchdog found the crew down for python:S1481 in arrow/parser.py at 03:12 EAT");
  assert.equal(long, "The Watchdog found the crew down for python:S1481 in…");
  assert.ok(long.length <= 61, long);
  assert.equal(criticalTitle("Critical: "), "A critical item");
  assert.equal(criticalTitle("Critical: : boom"), "A critical item");
  const night = cleanNight();
  night.splice(3, 0, { ...(cleanNight()[0] as LogLine), event: "crew.incident", result: "unexpected error", data: { note: "boom" }, critical: true });
  const [first] = charts(night).flags;
  assert.equal(first?.level, "critical");
  assert.equal(first?.title, "The crew hit an unexpected error at 21:00 UTC");
});

test("a cut title drops the trailing commas, full stops and spaces at its end, and a long run of commas is quick", () => {
  const lead = "The Watchdog found the crew down in arrow/parser.py at 03";
  assert.equal(lead.length, 57);
  assert.equal(criticalTitle(`Critical: ${lead},  then it came back`), `${lead}…`, "the cut ends in ', '");
  assert.equal(criticalTitle(`Critical: ${lead} .  then it came back`), `${lead}…`, "the cut ends in ' .'");
  assert.equal(criticalTitle(`Critical: ${lead};  then it came back`), `${lead}…`, "the cut ends in '; '");
  const started = performance.now();
  assert.equal(criticalTitle(",".repeat(10_000)), "…");
  assert.ok(performance.now() - started < 1000, "10000 commas take under a second");
});

test("a critical card's body does not repeat Critical: and its title, and starts upper case", () => {
  const text = "Critical: A job was stopped: unexplained: 4 jobs in 3 files";
  assert.equal(criticalBody(text, criticalTitle(text)), "Unexplained: 4 jobs in 3 files");
  assert.equal(criticalBody("A job was stopped: unexplained", "A job was stopped"), "Unexplained", "a reason without Critical: loses its title too");
  assert.equal(criticalBody("Critical: something odd", "Another title"), "Something odd", "Critical: goes even when the title does not follow");
  assert.equal(criticalBody("the gate read ERROR, so merges are held", "Main's SonarQube gate is red"), "the gate read ERROR, so merges are held", "a text with neither prefix is kept");
  const long = "Critical: The Watchdog found the crew down for python:S1481 in arrow/parser.py at 03:12 EAT";
  assert.equal(criticalBody(long, criticalTitle(long)), long.replace(/^Critical: /u, ""), "a cut title is not a prefix, so only Critical: goes");

  const night = new NightLog("run-critical", "2026-12-16T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  night.job(10, "C", S1481("arrow/c.py"), { kind: "parked", critical: true });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  const panel = sectionOf(page(night.lines), "Decide this morning");
  assert.doesNotMatch(panel, /Critical: A job was stopped/u);
  assert.match(panel, /<div class="title">A job was stopped<\/div><div class="why">Python:S1481 in arrow\/c\.py, parked because every candidate failed<\/div>/u);
  const lines = reportFacts(night.lines, "UTC", { links: LINKS }).needsYou.items.map(({ text }) => text);
  assert.ok(lines.includes("Critical: A job was stopped: python:S1481 in arrow/c.py, parked because every candidate failed"), "the Needs-you text is unchanged");
});

test("Decide this morning: cards keep their own height, the grouped card spans the row with its list in columns", () => {
  assert.match(PAGE_CSS, /\.cards\.attention\{align-items:start\}/u);
  assert.match(PAGE_CSS, /\.attention \.flag\.grouped\{grid-column:1\/-1\}/u);
  assert.match(PAGE_CSS, /\.flag \.links\{[^}]*columns:3 260px[^}]*\}/u);
  assert.match(PAGE_CSS, /\.flag \.links li\{[^}]*break-inside:avoid[^}]*\}/u);
  assert.match(PAGE_CSS, /@media \(max-width:600px\)\{[^@]*\.flag \.links\{columns:1\}/u, "one column on narrow screens");

  const panel = sectionOf(page(twoHeldNight()), "Decide this morning");
  assert.equal([...panel.matchAll(/<div class="card flag serious grouped">/gu)].length, 1);
  assert.match(panel, /2 pull requests wait for you<\/div><div class="why">by policy these changes are pr-only<\/div><ul class="links">/u);
  assert.match(panel, /<\/ul><div class="do">review each one and merge or close it<\/div>/u);
  assert.doesNotMatch(panel, /Held for a person/u, "the grouped card leaves the Needs-you line out");
  assert.doesNotMatch(sectionOf(page(roughNight()), "Decide this morning"), / grouped"/u, "one held pull request is not a grouped card");
});

test("a grouped card lists a pull request with no URL as plain text, never dropping it", () => {
  const flag = reportFacts(twoHeldNight(), "UTC", { links: {} }).charts.flags.find(({ title }) => title === "2 pull requests wait for you");
  assert.deepEqual(flag?.links, [{ label: "pull request 31: python:S125 in arrow/b.py" }, { label: "pull request 32: python:S1481 in arrow/a.py" }]);
  const html = buildDashboard(reportFacts(twoHeldNight(), "UTC", { links: {} }), { timeZone: "UTC", links: {}, mask: createMask(), markdownFile: "x/morning-report.md" });
  const panel = sectionOf(html, "Decide this morning");
  assert.match(panel, /<ul class="links"><li>pull request 31: python:S125 in arrow\/b\.py<\/li><li>pull request 32: python:S1481 in arrow\/a\.py<\/li><\/ul>/u);
  assert.doesNotMatch(panel, /Held for a person/u);
});

const page = (lines: readonly LogLine[]): string =>
  buildDashboard(reportFacts(lines, "UTC", { links: LINKS }), { timeZone: "UTC", links: LINKS, mask: createMask(), markdownFile: "x/morning-report.md" });

const sectionOf = (html: string, title: string): string => {
  const start = html.indexOf(`<h3>${title}`);
  assert.ok(start >= 0, `section ${title}`);
  const end = html.indexOf("</section>", start);
  return html.slice(start, end);
};

test("the night page: Decide this morning under the headline, one card per flag with an icon and the level word", () => {
  const html = page(roughNight());
  const decide = html.indexOf("<h3>Decide this morning");
  assert.ok(html.indexOf('class="headline"') < decide && decide < html.indexOf("<h3>At a glance"));
  const panel = sectionOf(html, "Decide this morning");
  assert.equal([...panel.matchAll(/<div class="card flag (critical|serious|warning|good)">/gu)].length, 6);
  assert.match(panel, /<div class="card flag serious"><div><span class="chip serious">/u, "the card's edge colour follows its level");
  assert.match(panel, /<span class="chip serious"><span class="icon" aria-hidden="true">!<\/span>serious<\/span>/u);
  assert.match(panel, /Pull request 21 waits for you.*review it and merge or close it.*<a href="https:\/\/github\.com\/owner\/fork\/pull\/21" rel="noopener noreferrer">pull request 21<\/a>/u);
  assert.match(sectionOf(page(cleanNight()), "Decide this morning"), /<span class="chip good">.*good<\/span>.*Nothing needs you\. Go get coffee\./u);
});

test("the charts: lanes, outcomes, park reasons, scorecard and SonarQube, each with its numbers and a title on every mark", () => {
  const html = page(roughNight());
  const lanes = sectionOf(html, "Agent lanes");
  assert.match(lanes, /Each row is an Omega agent\. A line between rows is one job handed from one agent to the next\./u);
  assert.match(lanes, /<rect [^>]*><title>R: [^<]*, review failed, /u, "a span's title names job, rule and result");
  assert.ok(lanes.includes("model unreachable") && lanes.includes("<summary>Show the numbers</summary>"));
  for (const mark of lanes.match(/<svg class="wide".*?<\/svg>/su)?.[0].match(/<(rect|path)[^>]*>(?!<title>)/gu) ?? []) assert.fail(`a mark without a title: ${mark}`);
  const ended = sectionOf(html, "How the jobs ended");
  assert.match(ended, /<strong>1<\/strong>&nbsp;merged.*<strong>1<\/strong>&nbsp;held for a person.*<strong>3<\/strong>&nbsp;parked/su);
  assert.ok(ended.includes("<summary>Show the numbers</summary>") && !ended.includes("<circle"), "a stacked bar, not a pie");
  const parked = sectionOf(html, "Why jobs were parked");
  assert.ok(parked.indexOf("<title>2 parked") < parked.indexOf("<title>1 parked"), "most first");
  assert.match(parked, /<title>2 parked: every candidate failed<\/title>/u);
  const card = sectionOf(html, "Rule scorecard");
  assert.match(card, /commented-out code.*python:S125.*suggest pr-only for python:S125 in arrow\/parser\.py/su);
  assert.match(card, /<svg class="meter" width="64" height="8" aria-hidden="true"><rect width="50%" height="8" rx="4" fill="var\(--c3\)"\/><\/svg>50%/u, "the bar's width is the rate, as an attribute");
  assert.match(PAGE_CSS, /\.meter\{display:inline-block;width:64px;height:8px;border-radius:4px;background:var\(--grid\)[^}]*overflow:hidden\}/u, "the bar's track");
  const legend = sectionOf(html, "Agent lanes").match(/<ul class="legend">.*?<\/ul>/su)?.[0] ?? "";
  assert.equal([...legend.matchAll(/<svg width="14" height="14" viewBox="0 0 14 14" class="swatch" aria-hidden="true">/gu)].length, 6, "every legend mark is a swatch");
  assert.match(PAGE_CSS, /\n\.swatch\{display:inline-block;width:14px;height:14px\}/u, "a swatch stays 14 px, inline");
  assert.ok(!html.includes('style="'), "no style attribute");
  assert.ok(!html.includes("<h3>SonarQube before and after"), "the hero holds the before and after counts");
  assert.match(html, /<dt>SonarQube open, before to after<\/dt><dd class="value">27&nbsp;&rarr;&nbsp;26<\/dd><dd class="note">1 fewer<\/dd>/u);
  assert.ok(sectionOf(page(restartNight()), "Agent lanes").includes('stroke="var(--fg)" stroke-width="2"><title>'), "the restart line crosses the lanes");
});

test("switches: read from the log, each with the command a person runs, and the page changes nothing", () => {
  const lines = roughNight();
  const clean = sectionOf(page(lines), "Switches");
  assert.match(clean, /Crew<\/div><div><span class="chip off">.*stopped<\/span>.*stop reason: window closed.*<code>systemctl --user start night-crew\.service<\/code>/su);
  assert.match(clean, /Merges<\/div><div><span class="chip warning">.*not recorded/su, "an old log without a switch line says so");
  assert.ok(clean.includes("<code>systemctl --user is-enabled night-crew.timer</code>") && clean.includes("this page does not say"));
  assert.match(clean, /Schedule<\/div><div><span class="chip"><span class="icon" aria-hidden="true">\?<\/span>read on the host/u, "neither on nor off");
  assert.match(clean, /library: automerge.*other: pr-only/su);
  assert.ok(!clean.includes("<table"), "the family chips stay; the rule modes are in the scorecard");
  assert.match(sectionOf(page(lines), "Rule scorecard"), /a function too complex to follow.*?<span class="chip off">.*?pr-only<\/span><\/td><td>suggest a person reads the next python:S3776 fix<\/td>/su);

  const held = [...lines];
  const read = { ...(lines[0] as LogLine), event: "switches.read", result: "", data: { when: "changed", stop_present: true, hold_present: true } };
  held.splice(3, 0, { ...(lines[0] as LogLine), event: "merges.held_by_crew", result: "held", data: {} }, read);
  held.pop();
  const switched = sectionOf(page(held), "Switches");
  assert.match(switched, /STOP file present.*<code>rm state\/STOP<\/code>/su);
  assert.match(switched, /merges off.*turned off by the crew after main&#39;s SonarQube gate read red.*<code>rm state\/HOLD_MERGES<\/code>/su);
  for (const html of [page(lines), page(held)]) assert.ok(!/<(form|button|input|select|textarea|script)\b/iu.test(html), "read-only");
  assert.equal(SWITCH_COMMANDS.stopCrew, "touch state/STOP");
});

/** One merged job of python:S1481, two left before a Fixer attempt; python:S125 only skipped by policy; python:S3776 only superseded. */
function skippedNight(): LogLine[] {
  const night = new NightLog("run-skips", "2026-12-18T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  night.job(10, "M", S1481("arrow/m.py"), { kind: "merged", pr: 5 });
  const untried = (minutes: number, job: string, where: { rule: string; file: string }, state: string): void => {
    night.state(minutes, "scout", job, where, "DISCOVERED");
    night.state(minutes + 1, "planner", job, where, "PLANNED");
    night.state(minutes + 2, "supervisor", job, where, state, { note: "by policy" });
  };
  untried(50, "S1", S1481("arrow/s1.py"), "SKIPPED");
  untried(55, "S2", S1481("arrow/s2.py"), "SUPERSEDED");
  untried(60, "P1", { rule: "python:S125", file: "arrow/p1.py" }, "SKIPPED");
  untried(65, "P2", { rule: "python:S125", file: "arrow/p2.py" }, "SKIPPED");
  untried(70, "C1", { rule: "python:S3776", file: "arrow/c1.py" }, "SUPERSEDED");
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night.lines;
}

test("success counts only tried jobs: a skip or a supersede before a Fixer attempt is in Skipped, never a failure", () => {
  const byRule = new Map(charts(skippedNight()).ruleScores.map((score) => [score.rule, score]));
  const pick = (rule: string) => {
    const score = byRule.get(rule);
    return score && { jobs: score.jobs, skipped: score.skipped, skippedByPolicy: score.skippedByPolicy, merged: score.merged, successRate: score.successRate };
  };
  assert.deepEqual(pick("python:S1481"), { jobs: 1, skipped: 2, skippedByPolicy: 1, merged: 1, successRate: 1 });
  assert.deepEqual(pick("python:S125"), { jobs: 0, skipped: 2, skippedByPolicy: 2, merged: 0, successRate: undefined });
  assert.deepEqual(pick("python:S3776"), { jobs: 0, skipped: 1, skippedByPolicy: 0, merged: 0, successRate: undefined });
  const card = sectionOf(page(skippedNight()), "Rule scorecard");
  assert.match(card, /<th scope="col">Rule<\/th><th scope="col" class="num">Jobs<\/th><th scope="col" class="num">Skipped<\/th><th scope="col" class="num">Merged<\/th>.*<th scope="col">Success<\/th><th scope="col">Mode now<\/th>/su);
  assert.match(card, /an unused local variable.*?<td class="num">1<\/td><td class="num">2<\/td><td class="num">1<\/td>.*?100%/su);
  assert.match(card, /commented-out code.*?<td class="num">0<\/td><td class="num">2<\/td>.*?<span class="muted">skipped by policy<\/span>/su);
  assert.match(card, /a function too complex to follow.*?<span class="muted">not tried<\/span>/su);
  assert.ok(!/>0%</u.test(card), "no rule with no tried job reads 0%");
});

test("three same-reason failures in a row: a serious flag, a rough tone and a headline that says so", () => {
  const night = signInNight();
  night.add(240, "supervisor", "crew.stop", "window_closed");
  const facts = reportFacts(night.lines, "UTC", { links: LINKS });
  assert.equal(facts.tone, "rough");
  assert.equal(
    facts.headline,
    "Rough night: the crew merged 3 fixes, and the after count was not read, no job was parked, 3 candidates in a row ended with exit code 1, and one thing to check: candidates failed in a row with the same exit code.",
  );
  assert.ok(!facts.headline.includes("nothing needs you"), "the headline agrees with the serious flag");
  assert.ok(buildReport(night.lines, "UTC", { links: LINKS }).includes(facts.headline), "the Markdown report leads with the same headline");
  assert.deepEqual(facts.charts.flags, [
    {
      level: "serious",
      title: "Candidates failed in a row with the same exit code",
      why: "3 candidates in a row ended with exit code 1: 3 candidates in a row ended with exit code 1 between 22:42 and 22:54 UTC",
      suggestion: "check the model sign-in before tonight",
    },
  ]);
  const decide = sectionOf(page(night.lines), "Decide this morning");
  assert.match(decide, /<span class="chip serious">.*Candidates failed in a row with the same exit code.*check the model sign-in before tonight/su);
  assert.ok(!decide.includes("Go get coffee"));

  const two = signInNight(2);
  two.add(240, "supervisor", "crew.stop", "window_closed");
  const calm = reportFacts(two.lines, "UTC", { links: LINKS });
  assert.equal(calm.tone, "clean", "two failures are no streak");
  assert.match(calm.headline, /^Quiet night, nobody woken: /u);
  assert.match(calm.headline, /nothing needs you urgently\.$/u, "no serious flag, nothing to check");
  assert.equal(calm.charts.flags[0]?.level, "good");

  const outage = signInNight();
  outage.add(100, "supervisor", "model.unavailable", "not reachable", { since: outage.at(100) });
  outage.add(145, "supervisor", "model.reachable", "reachable", { since: outage.at(100), until: outage.at(145) });
  outage.add(240, "supervisor", "crew.stop", "window_closed");
  const twoFlags = reportFacts(outage.lines, "UTC", { links: LINKS });
  assert.deepEqual(twoFlags.charts.flags.map(({ level }) => level), ["serious", "serious"]);
  assert.match(twoFlags.headline, /, and 2 things to check\.$/u);
});

test("one rules table on the night page, and every wide table in a card that scrolls sideways", () => {
  const html = page(roughNight());
  const ruleTables = [...html.matchAll(/<table><thead><tr><th scope="col">Rule<\/th>/gu)];
  assert.equal(ruleTables.length, 1, "the scorecard only");
  assert.ok(sectionOf(html, "Rule scorecard").includes("Mode now"));
  assert.equal([...html.matchAll(/<table>/gu)].length, [...html.matchAll(/<div class="scroll tablecard[^"]*"><table>/gu)].length, "every table sits in a card");
  assert.match(html, /<div class="scroll tablecard w960"><table><thead><tr><th scope="col">Rule<\/th>/u, "the scorecard keeps a minimum width");
  assert.match(PAGE_CSS, /\.tablecard\{overflow-x:auto;/u);
  assert.match(PAGE_CSS, /\.tablecard th:first-child,\.tablecard td:first-child\{position:sticky;left:0;/u, "the first column stays in view");
  assert.match(PAGE_CSS, /th\{[^}]*white-space:nowrap/u, "no column header is cut or wrapped");
});

test("a crafted rule, file or job key is escaped in every chart, tooltip and table", () => {
  const night = new NightLog("run-x", "2026-12-18T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  const where = { rule: `python:S1<b>"x"</b>`, file: `a/"><img src=x onerror=alert(1)>.py` };
  night.job(10, `J<script>`, where, { kind: "parked" });
  night.job(50, `K'"`, where, { kind: "parked" });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  const html = page(night.lines);
  assert.ok(!/<script|<img|<b>/iu.test(html), "no element from a value");
  assert.ok(html.includes("J&lt;script&gt;") && html.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("switches.read: written at every start, then only when STOP or HOLD_MERGES came or went", () => {
  const folder = mkdtempSync(join(tmpdir(), "switches-"));
  try {
    const written: EventFacts[] = [];
    const journal = { write: (facts: EventFacts) => void written.push(facts) };
    noteSwitches(journal, folder, "changed");
    assert.equal(written.length, 0, "nothing to compare with before a start");
    noteSwitches(journal, folder, "night_start");
    noteSwitches(journal, folder, "changed");
    assert.deepEqual(written.map(({ data }) => data), [{ when: "night_start", stop_present: false, hold_present: false }]);
    writeFileSync(join(folder, "HOLD_MERGES"), "person\n");
    noteSwitches(journal, folder, "changed");
    noteSwitches(journal, folder, "changed");
    writeFileSync(join(folder, "STOP"), "");
    noteSwitches(journal, folder, "changed");
    noteSwitches(journal, folder, "restart");
    assert.deepEqual(
      written.map(({ event, data }) => [event, data?.["when"], data?.["stop_present"], data?.["hold_present"]]),
      [
        ["switches.read", "night_start", false, false],
        ["switches.read", "changed", false, true],
        ["switches.read", "changed", true, true],
        ["switches.read", "restart", true, true],
      ],
    );
    noteSwitches(undefined, folder, "changed");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
