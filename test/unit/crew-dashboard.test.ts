import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { buildCrewDashboard, crewRuns, DASHBOARD_FILE, writeCrewDashboard } from "../../src/report/crew-dashboard.js";
import { DASHBOARD_CSP } from "../../src/report/html.js";
import { reportFiles, writeMorningReport } from "../../src/report/morning-report.js";
import { hashLine, FIRST_HASH, type LogLine } from "../../src/runlog/chain.js";
import { hourFile } from "../../src/runlog/log-files.js";
import { createMask } from "../../src/runlog/mask.js";
import { verifyLog } from "../../src/runlog/verify.js";
import { cleanNight, NightLog, restartNight, roughNight, S1481 } from "../support/night-logs.js";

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

const sectionOf = (html: string, title: string): string => {
  const start = html.indexOf(`<h2>${title}`);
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
    assert.match(html, /<h1>Night Crew<\/h1><p class="sub">Latest night: 17 Dec 2026, run <code>run-restart<\/code><\/p><p class="headline">/u);
    assert.ok(html.indexOf("<h2>Flags now") < html.indexOf("<h2>Switches") && html.indexOf("<h2>Switches") < html.indexOf("<h2>At a glance"));
    const glance = sectionOf(html, "At a glance");
    assert.match(glance, /Nights run<\/div><div class="value">4<\/div><div class="note">and 4 dry or short runs<\/div>/u);
    assert.match(glance, /Fixes merged<\/div><div class="value">5<\/div>/u);
    assert.match(glance, /Issues removed<\/div><div class="value">5<\/div><div class="note">from 3 nights with both counts<\/div>/u);
    assert.match(glance, /Critical lines<\/div><div class="value">1<\/div><div class="note">see each night&#39;s page|Critical lines<\/div><div class="value">1<\/div><div class="note">see each night's page/u, "the rough night's unreachable model");

    const trends = sectionOf(html, "Trends");
    assert.equal([...trends.matchAll(/<div class="card"><h3>/gu)].length, 4);
    assert.equal([...trends.matchAll(/<summary>Show the numbers<\/summary>/gu)].length, 4);
    assert.ok(!/y-axis|<g class="axis2"/u.test(trends), "one measure per chart");
    const merged = trends.slice(trends.indexOf("<h3>Merged</h3>"), trends.indexOf("<h3>Parked</h3>"));
    assert.equal([...merged.matchAll(/<title>[^<]*merged<\/title>/gu)].length, 4, "a title on every point (short run included)");
    assert.equal([...merged.matchAll(/font-weight="600"/gu)].length, 1, "the value on the last point only");

    const history = sectionOf(html, "History by day");
    const days = [...history.matchAll(/<h3>([^<]+) <span class="muted small">UTC, UTC day (\d{4}-\d{2}-\d{2})<\/span><\/h3>/gu)].map(([, , day]) => day);
    assert.deepEqual(days, ["2026-12-19", "2026-12-18", "2026-12-17", "2026-12-16", "2026-12-15", "2026-12-14", "2026-12-13"], "newest first, one heading per UTC day");
    assert.match(history, /<code>run-broken<\/code><\/td><td><span class="chip">[^]*?night<\/span><\/td><td><span class="chip critical"><span class="icon" aria-hidden="true">&#x2715;<\/span>log does not verify<\/span><\/td><td colspan="8" class="muted">no figures/u);
    assert.match(history, /<code>dry-now<\/code><\/td><td><span class="chip"><span class="icon" aria-hidden="true">&#x25CC;<\/span>dry run<\/span>/u);
    assert.match(history, /<code>dry-older<\/code>/u, "a kept copy such as dry-run.0219 is read too");
    assert.match(history, /<code>run-short<\/code><\/td><td><span class="chip"><span class="icon" aria-hidden="true">&#x25D1;<\/span>short run<\/span>/u);
    assert.match(history, /<code>run-clean<\/code>.*?<span class="chip good">[^]*?clean<\/span>.*?<a href="2026-12-15\/morning-report-run-clean\.html" rel="noopener noreferrer">night page<\/a> <a href="2026-12-15\/morning-report-run-clean\.md"/su);
    assert.match(history, /<code>run-rough<\/code>.*?no report yet/su, "a run with no report still shows its log figures");
    assert.match(history, /2 runs, 0 merged, 0 parked, 0 critical, 1 without figures/u);

    const rules = sectionOf(html, "Rules across all nights");
    assert.match(rules, /an unused local variable.*?<td class="num">3<\/td><td class="num">6<\/td><td class="num">5<\/td>/su);
    assert.match(rules, /commented-out code.*?automerge<\/td><td>suggest pr-only for python:S125 in arrow\/parser\.py <span class="chip warning">.*?table and evidence differ/su);
    assert.match(rules, /a function too complex to follow.*?pr-only<\/td><td>suggest a person reads the next python:S3776 fix<\/td>/su, "the table already agrees");
    assert.match(html, /<footer><p>Built from the run logs only\. Rebuild with <code>node dist\/src\/main\.js dashboard<\/code>; check the logs with <code>node dist\/src\/main\.js verify-log<\/code>\.<\/p><\/footer>/u);
  });
});

test("the crew page has no script, the CSP line, only the three hosts, and relative links that stay inside runs/", () => {
  withFixture((runs) => {
    writeMorningReport({ runsFolder: runs, runId: "run-rough", mask, links: LINKS });
    writeMorningReport({ runsFolder: join(runs, "dry-run"), runId: "dry-now", mask, links: LINKS });
    const html = readFileSync(join(runs, DASHBOARD_FILE), "utf8");
    assert.ok(html.includes(DASHBOARD_CSP) && !/<script/iu.test(html));
    assert.ok(!/<(form|button|input)\b/iu.test(html), "read-only");
    const hrefs = [...html.matchAll(/href="([^"]*)"/gu)].map(([, url]) => url ?? "");
    assert.ok(hrefs.includes("dry-run/2026-12-19/morning-report-dry-now.html"), hrefs.join("\n"));
    for (const href of hrefs) {
      if (/^https:/u.test(href)) {
        assert.match(href, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/|rules\.sonarsource\.com\/)/u);
        continue;
      }
      assert.ok(!href.includes("..") && !href.startsWith("/") && !href.includes(":"), href);
      const target = resolve(runs, href);
      assert.ok(target.startsWith(`${runs}/`) && existsSync(target), `${href} is a file inside runs/`);
    }
    assert.equal([...html.matchAll(/<a /gu)].length, [...html.matchAll(/rel="noopener noreferrer"/gu)].length);
  });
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
