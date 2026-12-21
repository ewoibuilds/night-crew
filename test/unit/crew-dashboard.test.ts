import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { buildCrewDashboard, crewRuns, DASHBOARD_FILE, TREND, writeCrewDashboard } from "../../src/report/crew-dashboard.js";
import { DASHBOARD_CSP } from "../../src/report/html.js";
import { HOUR, windowAndWorking } from "../../src/report/page-parts.js";
import { reportFiles, writeMorningReport } from "../../src/report/morning-report.js";
import { hashLine, FIRST_HASH, type LogLine } from "../../src/runlog/chain.js";
import { hourFile } from "../../src/runlog/log-files.js";
import { createMask } from "../../src/runlog/mask.js";
import { REPORT_CSS, STYLESHEET_FILE } from "../../src/report/stylesheet.js";
import { verifyLog } from "../../src/runlog/verify.js";
import { STOP_EXIT_CODES } from "../../src/domain/stop-reasons.js";
import { cleanNight, NightLog, restartNight, roughNight, S1481, signInNight } from "../support/night-logs.js";
import { TestNight } from "../support/night.js";

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };
const mask = createMask();

/** Writes lines to the hour files of `root` with a whole hash chain, after what is there already. */
function writeLog(root: string, lines: readonly LogLine[], previous = { hash: FIRST_HASH }): { hash: string } {
  let hash = previous.hash;
  for (const line of lines) {
    const text = JSON.stringify({ ...line, prev_hash: hash });
    const file = join(root, hourFile(new Date(line.time)));
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${text}\n`);
    hash = hashLine(text);
  }
  return { hash };
}

function brokenNight(): LogLine[] {
  const night = new NightLog("run-broken", "2026-12-18T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  night.job(10, "B1", S1481("arrow/x.py"), { kind: "merged", pr: 41 });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night.lines;
}

function shortRun(): LogLine[] {
  const run = new NightLog("run-short", "2026-12-18T10:00:00.000Z");
  run.add(0, "supervisor", "crew.start", "new run");
  run.add(30, "supervisor", "crew.stop", "operator_stop");
  return run.lines;
}

const dryRun = (runId: string, start: string): LogLine[] => {
  const run = new NightLog(runId, start);
  run.add(0, "supervisor", "crew.start", "new run");
  run.add(40, "supervisor", "crew.stop", "dry_run_done");
  return run.lines;
};

/** runs/ with three nights, a night whose log was changed afterwards, a short run, the dry-run folder and two copies. */
function fixture(): string {
  const runs = mkdtempSync(join(tmpdir(), "crew-dashboard-"));
  let chain = writeLog(runs, cleanNight());
  chain = writeLog(runs, roughNight(), chain);
  chain = writeLog(runs, restartNight(), chain);
  chain = writeLog(runs, shortRun(), chain);
  writeLog(runs, brokenNight(), chain);
  const tampered = join(runs, "2026-12-18", "21.jsonl");
  writeFileSync(tampered, readFileSync(tampered, "utf8").replace('"new run"', '"a changed run"'));
  writeLog(join(runs, "dry-run"), dryRun("dry-now", "2026-12-19T08:00:00.000Z"));
  writeLog(join(runs, "dry-run.1"), dryRun("dry-old", "2026-12-14T08:00:00.000Z"));
  writeLog(join(runs, "dry-run.0219"), dryRun("dry-older", "2026-12-13T08:00:00.000Z"));
  return runs;
}

const withFixture = (body: (runs: string) => void): void => {
  const runs = fixture();
  try {
    body(runs);
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
};

/** A part (an h3) or a whole group (an h2), up to the first section end after its heading. */
const sectionOf = (html: string, title: string): string => {
  const part = html.indexOf(`<h3>${title}`);
  const start = part >= 0 ? part : html.indexOf(`<h2>${title}`);
  assert.ok(start >= 0, `section ${title}`);
  return html.slice(start, html.indexOf("</section>", start));
};

test("every run under runs/ is read, dry runs and short runs included, each with its kind and its own chain check", () => {
  withFixture((runs) => {
    const found = crewRuns(runs, "UTC", LINKS);
    assert.deepEqual(
      found.map(({ runId, kind, verified }) => [runId, kind, verified]),
      [
        ["dry-older", "dry run", true],
        ["dry-old", "dry run", true],
        ["run-clean", "night", true],
        ["run-rough", "night", true],
        ["run-restart", "night", true],
        ["run-short", "short run", true],
        ["run-broken", "night", false],
        ["dry-now", "dry run", true],
      ],
    );
    assert.equal(found.find(({ runId }) => runId === "run-broken")?.facts, undefined, "no figures from a log that does not verify");
    assert.equal(found.find(({ runId }) => runId === "run-rough")?.facts?.charts.outcomes.merged, 1);
  });
});

test("the crew page: latest headline and flags, tiles across nights, trends, history by day, rules, and the footer", () => {
  withFixture((runs) => {
    writeMorningReport({ runsFolder: runs, runId: "run-clean", mask, links: LINKS, timeZone: "UTC", warn: (note) => assert.fail(note) });
    const html = readFileSync(join(runs, DASHBOARD_FILE), "utf8");
    assert.match(html, /<h1>Ewoibuilds Night Crew<\/h1><p class="sub">Latest night: 17 Dec 2026, run <code>run-restart<\/code><\/p><p class="headline">/u);
    const order = ["<h3>Flags now", "<h2>Trends", "<h3>At a glance", "<h3>History by day", "<h3>Rules across all nights", "<h3>Switches"].map((title) => html.indexOf(title));
    assert.ok(html.indexOf('class="headline"') < (order[0] ?? 0) && order.every((at, index) => at > 0 && (index === 0 || at > (order[index - 1] ?? 0))), order.join(" "));
    const band = html.slice(html.indexOf('<header class="hero">'), html.indexOf("</header>"));
    assert.match(band, /<dt>Nights run<\/dt><dd class="value">4<\/dd><dd class="note">and 4 dry or short runs<\/dd>/u);
    assert.match(band, /<dt>Fixes merged<\/dt><dd class="value">5<\/dd>/u);
    assert.match(band, /<dt>Merge success<\/dt><dd class="value">56%<\/dd><dd class="note">5 of 9 jobs tried; 0 skipped<\/dd>/u);
    assert.match(band, /<dt>Issues removed<\/dt><dd class="value">5<\/dd><dd class="note">from 3 nights with both counts<\/dd>/u);
    const glance = sectionOf(html, "At a glance");
    assert.match(glance, /Critical lines<\/div><div class="value">1<\/div><div class="note">see each night&#39;s page|Critical lines<\/div><div class="value">1<\/div><div class="note">see each night's page/u, "the rough night's unreachable model");

    const trends = sectionOf(html, "Trends");
    assert.equal([...trends.matchAll(/<div class="card"><h3>/gu)].length, 4);
    assert.equal([...trends.matchAll(/<summary>Show the numbers<\/summary>/gu)].length, 4);
    assert.ok(!/y-axis|<g class="axis2"/u.test(trends), "one measure per chart");
    const merged = trends.slice(trends.indexOf("<h3>Merged</h3>"), trends.indexOf("<h3>Parked</h3>"));
    assert.equal([...merged.matchAll(/<title>[^<]*merged<\/title>/gu)].length, 4, "a title on every point (short run included)");
    assert.equal([...merged.matchAll(/font-weight="600"/gu)].length, 1, "the value on the last point only");

    const history = sectionOf(html, "History by day");
    const days = [...history.matchAll(/<h4>([^<]+)<\/h4>/gu)].map(([, day]) => day);
    assert.deepEqual(
      days,
      ["Sat 19 Dec 2026, UTC", "Fri 18 Dec 2026, UTC", "Thu 17 Dec 2026, UTC", "Wed 16 Dec 2026, UTC", "Tue 15 Dec 2026, UTC", "Mon 14 Dec 2026, UTC", "Sun 13 Dec 2026, UTC"],
      "newest first, one heading per local day with its zone",
    );
    assert.match(history, /<code class="id" title="run-broken">broken<\/code><\/td><td><span class="chip">[^]*?night<\/span><\/td><td><span class="chip critical"><span class="icon" aria-hidden="true">&#x2715;<\/span>log does not verify<\/span><\/td><td colspan="8" class="muted">no figures/u);
    assert.match(history, /<code class="id" title="dry-now">ry-now<\/code><\/td><td><span class="chip"><span class="icon" aria-hidden="true">&#x25CC;<\/span>dry run<\/span>/u);
    assert.match(history, /<code class="id" title="dry-older">-older<\/code>/u, "a kept copy such as dry-run.0219 is read too");
    assert.match(history, /<code class="id" title="run-short">-short<\/code><\/td><td><span class="chip"><span class="icon" aria-hidden="true">&#x25D1;<\/span>short run<\/span>/u);
    assert.match(
      history,
      /title="run-clean">-clean<\/code>.*?<span class="chip good">[^]*?clean<\/span>.*?<a href="2026-12-15\/morning-report-run-clean\.html" rel="noopener noreferrer" title="night page of run run-clean">night page<\/a> <a href="2026-12-15\/morning-report-run-clean\.md"/su,
    );
    assert.match(history, /title="run-rough">-rough<\/code>.*?no report yet/su, "a run with no report still shows its log figures");
    assert.match(history, /<th[^>]*>Window and working<\/th>/u);
    assert.match(history, /title="run-clean">-clean<\/code>.*?<td class="num">\d+\.\d h window, \d+\.\d h working<\/td>/su, "the window and the working time apart");
    assert.match(history, /2 runs, 0 merged, 0 parked, 0 critical, 1 without figures/u);

    const rules = sectionOf(html, "Rules across all nights");
    assert.match(rules, /an unused local variable.*?<td class="num">3<\/td><td class="num">6<\/td><td class="num">0<\/td><td class="num">5<\/td>/su);
    assert.match(rules, /commented-out code.*?pr-only<\/td><td>suggest pr-only for python:S125 in arrow\/parser\.py<\/td>/su, "the table now makes python:S125 in a library file pr-only");
    assert.match(rules, /a function too complex to follow.*?pr-only<\/td><td>suggest a person reads the next python:S3776 fix<\/td>/su, "the table already agrees");
    const switches = sectionOf(html, "Switches");
    assert.match(switches, /<details><summary>Rule modes<\/summary><div class="scroll tablecard w560"><table>/u, "the rule table is folded, closed by default");
    assert.ok(!switches.includes("<details open") && switches.includes("in arrow/locales.py"), "a table row with no job that night is listed too");
    assert.match(html, /<footer><p>Built from the run logs only\. Rebuild with <code>node dist\/src\/main\.js dashboard<\/code>; check the logs with <code>node dist\/src\/main\.js verify-log<\/code>\.<\/p><\/footer>/u);
  });
});

test("the history strip has one tile per run, newest first, each with its kind, status, counts and night page", () => {
  withFixture((runs) => {
    writeMorningReport({ runsFolder: runs, runId: "run-clean", mask, links: LINKS, timeZone: "UTC", warn: (note) => assert.fail(note) });
    const html = readFileSync(join(runs, DASHBOARD_FILE), "utf8");
    const strip = sectionOf(html, "Every run, newest first");
    const tiles = strip.split("<li>").slice(1);
    assert.equal(tiles.length, crewRuns(runs, "UTC", LINKS).length, "one tile per run");
    assert.equal([...strip.matchAll(/<div class="run (good|warning|serious|critical)">/gu)].length, tiles.length);
    assert.ok(tiles[0]?.includes('<div class="when">19 Dec 08:00 UTC</div>') && tiles[0].includes("dry run</span>"), "the newest run first, with its date and time");
    const broken = tiles.find((tile) => tile.includes("log does not verify")) ?? "";
    assert.match(broken, /<div class="run critical">.*night<\/span>.*no figures/su);
    const clean = tiles.find((tile) => tile.includes("morning-report-run-clean.html")) ?? "";
    assert.match(clean, /<div class="run good">.*<span class="chip good">[^]*?clean<\/span><\/div><div class="counts">\d+ merged, \d+ parked<\/div><div><a href="2026-12-15\/morning-report-run-clean\.html" rel="noopener noreferrer" title="night page of run run-clean">night page<\/a>/su);
    assert.equal([...strip.matchAll(/<a /gu)].length, 1, "a link only where a night page exists");
  });
});

test("the crew page has no script, the CSP line, only the three hosts, and relative links that stay inside runs/", () => {
  withFixture((runs) => {
    writeMorningReport({ runsFolder: runs, runId: "run-rough", mask, links: LINKS });
    writeMorningReport({ runsFolder: join(runs, "dry-run"), runId: "dry-now", mask, links: LINKS });
    const page = readFileSync(join(runs, DASHBOARD_FILE), "utf8");
    // The two hrefs that are not links: the tab icon, a data: SVG, which the CSP's img-src allows, and the shared stylesheet.
    assert.equal([...page.matchAll(/<link\b/gu)].length, 2, "two link elements");
    const html = page.replace(/<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,[^"]*">/u, "").replace('<link rel="stylesheet" href="report.css">', "");
    assert.ok(!/<link\b/u.test(html), "the link elements are the data: icon and the stylesheet");
    assert.ok(html.includes(DASHBOARD_CSP) && !/<script/iu.test(html));
    assert.ok(!/<(form|button|input)\b/iu.test(html), "read-only");
    const hrefs = [...html.matchAll(/href="([^"]*)"/gu)].map(([, url]) => url ?? "");
    assert.ok(hrefs.includes("dry-run/2026-12-19/morning-report-dry-now.html"), hrefs.join("\n"));
    for (const href of hrefs) {
      if (href.startsWith("#")) {
        assert.ok(html.includes(` id="${href.slice(1)}"`), `${href} is a section of the page`);
        continue;
      }
      if (/^https:/u.test(href)) {
        assert.match(href, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/|rules\.sonarsource\.com\/)/u);
        continue;
      }
      assert.ok(!href.includes("..") && !href.startsWith("/") && !href.includes(":"), href);
      const target = resolve(runs, href);
      assert.ok(target.startsWith(`${runs}/`) && existsSync(target), `${href} is a file inside runs/`);
    }
    assert.equal([...html.matchAll(/<a /gu)].length - [...html.matchAll(/<a (class="skip" )?href="#/gu)].length, [...html.matchAll(/rel="noopener noreferrer"/gu)].length);
  });
});

test("history groups by the local day it shows, newest first; short ids; success over tried jobs; a sign-in streak is rough", () => {
  const runs = mkdtempSync(join(tmpdir(), "crew-local-"));
  try {
    // EAT is UTC+3: the second night starts on UTC day 2026-12-18 but on Saturday 19 December in Nairobi.
    const day = new NightLog("night-aa11aa", "2026-12-18T08:00:00.000Z");
    day.add(0, "supervisor", "crew.start", "new run");
    day.job(10, "A", S1481("arrow/a.py"), { kind: "merged", pr: 1 });
    day.add(240, "supervisor", "crew.stop", "window_closed");
    const lost = signInNight();
    for (const [index, rule] of ["python:S125", "python:S125", "python:S125", "python:S125"].entries()) {
      const where = { rule, file: `arrow/skip${index}.py` };
      lost.state(150 + index, "scout", `S${index}`, where, "DISCOVERED").state(150 + index, "planner", `S${index}`, where, "PLANNED").state(150 + index, "supervisor", `S${index}`, where, "SKIPPED");
    }
    lost.job(200, "P", { rule: "python:S3776", file: "arrow/p.py" }, { kind: "parked" });
    lost.add(240, "supervisor", "crew.stop", "window_closed");
    const short = new NightLog("short-cc33cc", "2026-12-19T03:00:00.000Z");
    short.add(0, "supervisor", "crew.start", "new run");
    short.add(30, "supervisor", "crew.stop", "operator_stop");
    let chain = writeLog(runs, day.lines);
    chain = writeLog(runs, lost.lines, chain);
    writeLog(runs, short.lines, chain);
    writeLog(join(runs, "dry-run"), dryRun("dry-now", "2026-12-19T08:00:00.000Z"));
    writeMorningReport({ runsFolder: runs, runId: "night-fd055c", mask, links: LINKS, timeZone: "Africa/Nairobi", warn: (note) => assert.fail(note) });
    const html = readFileSync(join(runs, DASHBOARD_FILE), "utf8");

    const history = sectionOf(html, "History by day");
    const groups = history.split('<details class="day"').slice(1);
    assert.ok(groups[0]?.startsWith(" open>") && groups.slice(1).every((group) => group.startsWith("><summary>")), "only the newest day is open");
    assert.deepEqual(
      groups.map((group) => [/<h4>([^<]+)<\/h4>/u.exec(group)?.[1], [...group.matchAll(/<code class="id" title="([^"]+)">([^<]+)<\/code>/gu)].map(([, full, shown]) => `${full}=${shown}`)]),
      [
        ["Sat 19 Dec 2026, EAT", ["dry-now=ry-now", "short-cc33cc=cc33cc", "night-fd055c=fd055c"]],
        ["Fri 18 Dec 2026, EAT", ["night-aa11aa=aa11aa"]],
      ],
      "one group per local day, newest run first inside it",
    );
    assert.match(history, /title="night-fd055c">fd055c<\/code>.*?<span class="chip warning"><span class="icon" aria-hidden="true">&#x25B2;<\/span>rough<\/span>/su);
    assert.match(history, /<a href="2026-12-18\/morning-report-night-fd055c\.html" rel="noopener noreferrer" title="night page of run night-fd055c">night page<\/a>/u);
    const css = readFileSync(join(runs, STYLESHEET_FILE), "utf8");
    assert.match(css, /\.tablecard\{overflow-x:auto;/u);
    assert.match(css, /code\.id\{white-space:nowrap;overflow-wrap:normal\}/u, "an id never breaks across lines");
    assert.equal([...html.matchAll(/<table>/gu)].length, [...html.matchAll(/<div class="scroll tablecard[^"]*"><table>/gu)].length, "every table sits in a card that scrolls sideways");

    // As on the night page: the short title in the display size, the full sentence once under it as the lead.
    const band = html.slice(html.indexOf('<header class="hero">'), html.indexOf("</header>"));
    assert.match(band, /<p class="headline">Rough night, <span class="key">\d+<\/span> fix(?:es)? merged<\/p><p class="lead">Rough night: [^<]*3 candidates in a row ended with exit code 1[^<]*<\/p>/u);
    assert.equal(band.split("3 candidates in a row ended with exit code 1").length, 2, "the full sentence once, as the lead");
    assert.match(sectionOf(html, "Flags now"), /<span class="chip serious">.*?Candidates failed in a row with the same exit code.*?check the model sign-in before tonight/su);
    assert.match(html, /<dt>Merge success<\/dt><dd class="value">80%<\/dd><dd class="note">4 of 5 jobs tried; 4 skipped<\/dd>/u);
    const rules = sectionOf(html, "Rules across all nights");
    assert.match(rules, /commented-out code.*?<td class="num">1<\/td><td class="num">0<\/td><td class="num">4<\/td>.*?<span class="muted">skipped by policy<\/span>/su);

    const trends = sectionOf(html, "Trends");
    const merged = trends.slice(trends.indexOf("<h3>Merged</h3>"), trends.indexOf("<h3>Parked</h3>"));
    const labels = [...merged.matchAll(/<text class="axis"[^>]*>([^<]+)<\/text>/gu)].map(([, label]) => label);
    assert.deepEqual(labels, ["18 Dec 11:00", "19 Dec 01:30", "19 Dec 06:00"], "the local start of each run, dry run left out");
    assert.equal(new Set(labels).size, labels.length, "never two identical labels");
    assert.ok(!trends.includes("dry-now"), "dry runs stay out of the trends");
    assert.match(merged, /<text class="axis range"[^>]*>max 3<\/text><text class="axis range"[^>]*>min 0<\/text>/u, "the y range at the left");
    // The min and max labels end left of the plot area, and every bar and point starts right of it, so none overlaps a mark.
    const ranges = [...trends.matchAll(/<text class="axis range" x="([\d.]+)"[^>]*text-anchor="end"/gu)].map(([, at]) => Number(at));
    const marks = [
      ...[...trends.matchAll(/<path d="M([\d.]+),/gu)].map(([, at]) => Number(at)),
      ...[...trends.matchAll(/<circle cx="([\d.]+)" cy="[\d.]+" r="([\d.]+)"/gu)].map(([, at, r]) => Number(at) - Number(r)),
    ];
    assert.ok(ranges.length >= 4 && marks.length >= 4, `ranges ${ranges.length}, marks ${marks.length}`);
    assert.ok(Math.max(...ranges) <= TREND.left, "the range labels end left of the plot area");
    assert.ok(Math.min(...marks) > Math.max(...ranges) + 8, `the leftmost mark starts at ${Math.min(...marks)}, clear of the labels`);
    assert.equal([...merged.matchAll(/font-weight="600">0<\/text>/gu)].length, 1, "the last value is labelled");
    assert.ok(((TREND.bottom - TREND.top) / TREND.width) * 300 >= 140, "the plot is at least 140 px tall in a 300 px card");
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
});

test("a suggestion stricter than the table's mode carries the warning chip", () => {
  const runs = mkdtempSync(join(tmpdir(), "crew-differ-"));
  try {
    const night = new NightLog("run-differ", "2026-12-15T21:00:00.000Z");
    night.add(0, "supervisor", "crew.start", "new run");
    night.job(10, "P1", S1481("arrow/x.py"), { kind: "parked" });
    night.job(50, "P2", S1481("arrow/x.py"), { kind: "parked" });
    night.add(480, "supervisor", "crew.stop", "window_closed");
    writeLog(runs, night.lines);
    const html = buildCrewDashboard(crewRuns(runs, "UTC", LINKS), { mask, timeZone: "UTC", links: LINKS });
    const rules = sectionOf(html, "Rules across all nights");
    assert.match(rules, /an unused local variable.*?automerge<\/td><td>suggest pr-only for python:S1481 in arrow\/x\.py <span class="chip warning">.*?table and evidence differ/su);
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
});

test("the window and the working time are shown apart, and a missing one says not recorded", () => {
  assert.equal(windowAndWorking(8 * HOUR, 1.2 * HOUR), "8.0 h window, 1.2 h working");
  assert.equal(windowAndWorking(8 * HOUR, undefined), "8.0 h window, working not recorded");
  assert.equal(windowAndWorking(undefined, undefined), "window not recorded, working not recorded");
});

test("a crafted rule, file and run id are escaped on the crew page", () => {
  const runs = mkdtempSync(join(tmpdir(), "crew-crafted-"));
  try {
    const night = new NightLog(`r"><script>alert(1)</script>`, "2026-12-15T21:00:00.000Z");
    night.add(0, "supervisor", "crew.start", "new run");
    night.job(10, "J", { rule: `python:S1<img src=x>`, file: `a/"><b>x</b>.py` }, { kind: "merged", pr: 2 });
    night.add(480, "supervisor", "crew.stop", "window_closed");
    writeLog(runs, night.lines);
    const html = buildCrewDashboard(crewRuns(runs, "UTC", LINKS), { mask, timeZone: "UTC", links: LINKS });
    assert.ok(!/<script|<img|<b>/iu.test(html), "no element from a value");
    assert.ok(html.includes("r&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;") && html.includes("python:S1&lt;img src=x&gt;"));
    const { html: page } = reportFiles(night.lines, night.runId);
    assert.ok(!page.includes("<") && !page.includes('"'), "the report's file name is made safe");
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
});

test("the night pages and the crew page link one stylesheet, report.css in their runs folder, and carry no CSS of their own", () => {
  withFixture((runs) => {
    writeMorningReport({ runsFolder: runs, runId: "run-rough", mask, links: LINKS, timeZone: "UTC", warn: (note) => assert.fail(note) });
    writeMorningReport({ runsFolder: join(runs, "dry-run"), runId: "dry-now", mask, links: LINKS, timeZone: "UTC", warn: (note) => assert.fail(note) });
    for (const folder of [runs, join(runs, "dry-run")]) assert.equal(readFileSync(join(folder, STYLESHEET_FILE), "utf8"), REPORT_CSS, `${folder}/report.css`);
    const dry = join(runs, "dry-run");
    // Each page, the href it should use, and the runs folder whose stylesheet that href must reach.
    const pages = [
      [join(runs, reportFiles(roughNight(), "run-rough").html), "../report.css", runs],
      [join(dry, reportFiles(dryRun("dry-now", "2026-12-19T08:00:00.000Z"), "dry-now").html), "../report.css", dry],
      [join(runs, DASHBOARD_FILE), "report.css", runs],
    ] as const;
    for (const [file, href, folder] of pages) {
      const html = readFileSync(file, "utf8");
      const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]*)">/gu)].map(([, url]) => url);
      assert.deepEqual(links, [href], `${file} links the stylesheet once`);
      assert.ok(html.indexOf(`<link rel="stylesheet"`) < html.indexOf("</head>"), "in the head");
      assert.equal(resolve(dirname(file), href), join(folder, STYLESHEET_FILE), "the runs folder's own stylesheet");
      assert.ok(!html.includes('style="') && !/<style/iu.test(html), `${file}: no inline style`);
    }
  });
});

test("writeCrewDashboard alone writes report.css beside index.html", () => {
  const runs = mkdtempSync(join(tmpdir(), "crew-css-"));
  try {
    writeLog(runs, cleanNight());
    writeCrewDashboard({ runsFolder: runs, mask, timeZone: "UTC" });
    assert.equal(readFileSync(join(runs, STYLESHEET_FILE), "utf8"), REPORT_CSS);
    assert.ok(readFileSync(join(runs, DASHBOARD_FILE), "utf8").includes('<link rel="stylesheet" href="report.css">'));
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
});

test("verify-log ignores runs/index.html and the dry-run folders", () => {
  const runs = mkdtempSync(join(tmpdir(), "crew-verify-"));
  try {
    writeLog(runs, cleanNight());
    writeLog(join(runs, "dry-run"), dryRun("dry-now", "2026-12-19T08:00:00.000Z"));
    const before = verifyLog(runs);
    writeCrewDashboard({ runsFolder: runs, mask, timeZone: "UTC" });
    assert.ok(existsSync(join(runs, DASHBOARD_FILE)));
    const after = verifyLog(runs);
    assert.deepEqual(after.problems, []);
    assert.deepEqual({ files: after.files, lines: after.lines, lastHash: after.lastHash }, { files: before.files, lines: before.lines, lastHash: before.lastHash });
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
});

test("a dashboard that cannot be written is a warning: the night's report still exists and nothing throws", () => {
  const runs = mkdtempSync(join(tmpdir(), "crew-fail-"));
  try {
    writeLog(runs, cleanNight());
    mkdirSync(join(runs, DASHBOARD_FILE, "in-the-way"), { recursive: true });
    const warnings: string[] = [];
    const file = writeMorningReport({ runsFolder: runs, runId: "run-clean", mask, links: LINKS, warn: (note) => void warnings.push(note) });
    assert.ok(existsSync(join(runs, file)) && existsSync(join(runs, file.replace(/\.md$/u, ".html"))));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /^the crew dashboard runs\/index\.html was not written: /u);
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
});

test("a stop writes runs/index.html after the log is closed, and the page names this run", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const seen: string[][] = [];
  const dashboard: typeof writeCrewDashboard = (target) => {
    const check = verifyLog(target.runsFolder);
    seen.push([target.runsFolder, ...check.problems, ...check.notes]);
    return writeCrewDashboard(target);
  };
  assert.equal(await night.run({ dashboard }), "window_closed");
  assert.deepEqual(seen, [[night.folders.runs]], "written once, in the runs folder, with every log file pinned and no problem");
  const runId = night.events()[0]?.run_id ?? "";
  const page = readFileSync(join(night.folders.runs, DASHBOARD_FILE), "utf8");
  assert.ok(page.includes(runId), "the page names this run");
  assert.ok(!page.includes("log does not verify"));
});

test("a dry-run stop writes the dashboard in the top runs folder, not in runs/dry-run", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const top = night.folders.runs;
  const folders = { ...night.folders, runs: join(top, "dry-run") };
  assert.equal(await night.run({ dryRun: true, folders }), "operator_stop");
  assert.ok(!existsSync(join(folders.runs, DASHBOARD_FILE)), "no dashboard in runs/dry-run");
  const page = readFileSync(join(top, DASHBOARD_FILE), "utf8");
  const [first] = crewRuns(top);
  assert.equal(first?.kind, "dry run");
  assert.ok(page.includes(first?.runId ?? "missing"), "the top page names the dry run");
});

test("a dashboard write that throws at the stop changes neither the stop reason, the exit code, the report nor the log", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  let reportThen = "";
  let logThen = "";
  const dashboard = (): never => {
    reportThen = night.report();
    logThen = JSON.stringify(night.events());
    throw new Error("disk full\nsecond line");
  };
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (text: string) => written.push(text));
  const reason = await night.run({ dashboard });
  t.mock.restoreAll();
  assert.equal(reason, "window_closed");
  const stop = night.events("crew.stop").at(-1);
  assert.equal(stop?.result, "window_closed");
  assert.equal(stop?.data?.["exit"], STOP_EXIT_CODES.window_closed);
  assert.notEqual(reportThen, "", "the report was there before the dashboard write");
  assert.equal(night.report(), reportThen, "the report is unchanged");
  assert.equal(JSON.stringify(night.events()), logThen, "nothing is written to the log after it is closed");
  assert.deepEqual(verifyLog(night.folders.runs).problems, []);
  // The start's own line about its night, then the one masked line of the failed write.
  assert.equal(written.length, 2, JSON.stringify(written));
  assert.match(written[0] ?? "", /^This start opened a new night; /u);
  assert.equal(written[1], "The crew dashboard runs/index.html was not refreshed at the stop: disk full\n");
});
