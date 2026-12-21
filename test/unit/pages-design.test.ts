import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BRAND_FOLDER, brandFile, FAVICON, LOGO, MARK } from "../../src/report/brand.js";
import { reportContent } from "../../src/notify/messages.js";
import { comicPanels, framesHeading } from "../../src/report/comic.js";
import { buildCrewDashboard, CREW_SECTIONS, type RunEntry } from "../../src/report/crew-dashboard.js";
import { CREW_NAME } from "../../src/report/crew-name.js";
import { buildDashboard, NIGHT_SECTIONS } from "../../src/report/dashboard.js";
import { activeTabCss, DASHBOARD_CSP, escapeHtml, markKeyNumber, PAGE_CSS, type NavItem } from "../../src/report/html.js";
import { CREW_STYLESHEET_HREF, NIGHT_STYLESHEET_HREF, REPORT_CSS } from "../../src/report/stylesheet.js";
import { buildReport, reportFacts, wavSeconds, type ReportFacts } from "../../src/report/morning-report.js";
import { criticalBody } from "../../src/report/night-charts.js";
import { CHAR, LABEL, W } from "../../src/report/page-parts.js";
import { voiceScript } from "../../src/report/voice.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { createMask } from "../../src/runlog/mask.js";
import { cleanNight, NightLog, restartNight, roughNight, S1481 } from "../support/night-logs.js";

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };
const NIGHTS = [cleanNight(), roughNight(), restartNight()];

const nightPage = (lines: readonly LogLine[], voice?: { wav: string; lines: string[]; seconds?: number }): string => pageOf(reportFacts(lines, "UTC", { links: LINKS }), voice);

const pageOf = (facts: ReportFacts, voice?: { wav: string; lines: string[]; seconds?: number }): string =>
  buildDashboard(facts, {
    timeZone: "UTC",
    links: LINKS,
    mask: createMask(),
    markdownFile: "x/morning-report.md",
    ...(voice === undefined ? {} : { voice }),
  });

const entry = (lines: readonly LogLine[]): RunEntry => {
  const runId = lines[0]?.run_id ?? "none";
  return {
    runId,
    folder: "",
    kind: "night",
    verified: true,
    ...(lines[0] === undefined ? {} : { first: lines[0].time }),
    ...(lines.at(-1) === undefined ? {} : { last: lines.at(-1)?.time }),
    facts: reportFacts(lines, "UTC", { runId, links: LINKS }),
  } as RunEntry;
};

/** One night whose only news is an issue found again while its earlier pull request is still open. */
const coveredLine = (hour: number, event: string, result: string, data: NonNullable<LogLine["data"]> = {}): LogLine => ({
  time: `2026-12-20T0${hour}:00:00.000Z`,
  mono_ms: hour,
  run_id: "covered-night",
  job_id: null,
  agent: "scout",
  event,
  result,
  data,
  prev_hash: "",
});
const coveredNight = (): LogLine[] => [
  coveredLine(0, "crew.start", "new run", { max_jobs: 5 }),
  coveredLine(1, "scout.known", "issue AZ-1 already has pull request 25", { issue: "AZ-1", job: "AZ-1.old", state: "HELD_FOR_PERSON", pr: 25, round: 1 }),
  coveredLine(2, "crew.stop", "window_closed"),
];

const crewPage = (): string => buildCrewDashboard(NIGHTS.map(entry), { mask: createMask(), timeZone: "UTC", links: LINKS });

/** The text a person can see or hear: every text node and the aria labels, alt text and titles. */
function visibleText(page: string): string {
  const labels = [...page.matchAll(/\s(?:aria-label|alt|title)="([^"]*)"/gu)].map(([, value]) => value ?? "");
  return [page.replace(/<[^>]+>/gu, " "), ...labels].join("\n");
}

function assertNavigation(html: string, items: readonly NavItem[]): void {
  const links = items.map(({ id, label }) => `<li><a href="#${id}">${label}</a></li>`).join("");
  assert.ok(html.includes(`<nav class="sections" aria-label="Sections of this page"><ul>${links}</ul></nav>`), "a real list of anchor links, in order");
  const at = items.map(({ id }) => html.indexOf(`<section class="group" id="${id}"><h2>`));
  assert.ok(at.every((place, index) => place > 0 && (index === 0 || place > (at[index - 1] ?? 0))), `every section is there, in the same order: ${at.join(" ")}`);
  for (const { id } of items) assert.equal(html.split(` id="${id}"`).length, 2, `one element with id ${id}`);
  assert.ok(html.indexOf('<a class="skip" href="#main">') < html.indexOf("<header") && html.includes('<main id="main">'), "a skip link to the main content");
  assert.ok(html.indexOf('<header class="hero">') < html.indexOf("<nav") && html.indexOf("</nav>") < html.indexOf("<main"), "the hero, then the navigation, then the content");
}

test("both pages count an issue that already had a pull request as such, never as parked or failed", () => {
  const night = visibleText(nightPage(coveredNight()));
  assert.match(night, /already had a pull request/u, "a segment of How the jobs ended");
  assert.match(night, /Already had a pull request: 1 issue \(AZ-1\)/u, "a line of Also happened");
  const crew = visibleText(buildCrewDashboard([entry(coveredNight())], { mask: createMask(), timeZone: "UTC", links: LINKS }));
  assert.match(crew, /0 merged, 0 parked, 1 already had a pull request/u);
  assert.doesNotMatch(visibleText(crewPage()), /already had a pull request/u, "nights without one do not mention it");
});

test("both pages carry the section navigation and the matching section ids", () => {
  assert.deepEqual(NIGHT_SECTIONS.map(({ label }) => label), ["Summary", "Story", "Timeline", "Agents", "Jobs", "Rules", "Controls", "Changes"]);
  assert.deepEqual(CREW_SECTIONS.map(({ label }) => label), ["Tonight", "Trends", "History", "Rules", "Controls"]);
  for (const lines of NIGHTS) assertNavigation(nightPage(lines), NIGHT_SECTIONS);
  assertNavigation(crewPage(), CREW_SECTIONS);
});

test("the hero holds the title, the headline, one status chip and four figures", () => {
  const night = nightPage(roughNight());
  const band = night.slice(night.indexOf('<header class="hero">'), night.indexOf("</header>"));
  assert.match(band, /<p class="status"><span>Status<\/span><span class="chip critical">[^]*?critical<\/span><\/p>/u, "the rough night's unreachable model makes it critical");
  assert.equal([...band.matchAll(/<span class="chip /gu)].length, 1, "one status chip");
  assert.deepEqual([...band.matchAll(/<dt>([^<]+)<\/dt>/gu)].map(([, label]) => label), ["Merged", "SonarQube open, before to after", "Parked", "Cost per merged fix"]);
  assert.match(band, /<dd class="value">27&nbsp;&rarr;&nbsp;26<\/dd><dd class="note">1 fewer<\/dd>/u);
  const crew = crewPage();
  const crewBand = crew.slice(crew.indexOf('<header class="hero">'), crew.indexOf("</header>"));
  assert.deepEqual([...crewBand.matchAll(/<dt>([^<]+)<\/dt>/gu)].map(([, label]) => label), ["Nights run", "Fixes merged", "Issues removed", "Merge success"]);
  assert.equal([...crewBand.matchAll(/<span class="chip /gu)].length, 1, "one status chip");
});

test("no visible text calls the strip a comic, and the heading counts its real frames", () => {
  for (const lines of NIGHTS) {
    const html = nightPage(lines, { wav: "note.wav", lines: ["Reporter: Good morning."], seconds: 42 });
    assert.ok(!/comic/iu.test(visibleText(html)), "the night page never says comic");
    const count = comicPanels(reportFacts(lines, "UTC", { links: LINKS }), { timeZone: "UTC" }).length;
    assert.ok(count >= 4 && count <= 6);
    assert.ok(html.includes(`<h3>${framesHeading(count)}</h3>`), framesHeading(count));
    assert.ok(!html.includes('class="cap"'), "no caption row repeats the frames' own titles");
    assert.equal([...html.matchAll(/<ol class="frames n\d"><li><svg /gu)].length, 1, "the frames, each its own svg");
    assert.ok(html.includes("<summary>Read the frames</summary>"), "the text version stays");
    assert.match(html, /<h3>The morning briefing<\/h3><div class="briefing"><p class="length">Length 0:42<\/p><audio /u);
  }
  assert.ok(!/comic/iu.test(visibleText(crewPage())), "the crew page never says comic");
  assert.deepEqual([4, 5, 6].map(framesHeading), ["Last night, in four frames", "Last night, in five frames", "Last night, in six frames"]);
});

/** The two elements that name a source: the tab icon, a data: SVG, which the CSP's img-src allows, and the stylesheet. */
const ICON_LINK = /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,[^"]*">/u;
const withoutHeadLinks = (html: string, stylesheet: string): string => {
  const sheet = `<link rel="stylesheet" href="${stylesheet}">`;
  assert.equal([...html.matchAll(/<link\b/gu)].length, 2, "two link elements");
  assert.match(html, ICON_LINK, "one is the data: icon");
  assert.equal(html.split(sheet).length, 2, `one is the stylesheet, ${stylesheet}`);
  return html.replace(ICON_LINK, "").replace(sheet, "");
};

const allPages = (): (readonly [string, string])[] => [...NIGHTS.map((lines) => [nightPage(lines), NIGHT_STYLESHEET_HREF] as const), [crewPage(), CREW_STYLESHEET_HREF] as const];

test("the CSP line allows styles only from the pages' own folder, no script, and links go only to the three allowed hosts", () => {
  assert.equal(DASHBOARD_CSP, `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src data:; media-src 'self'">`);
  assert.ok(!DASHBOARD_CSP.includes("'unsafe-") && !DASHBOARD_CSP.includes("'nonce-") && !/'sha\d+-/u.test(DASHBOARD_CSP), "no unsafe source, nonce or hash");
  for (const [page, stylesheet] of allPages()) {
    const html = withoutHeadLinks(page, stylesheet);
    assert.equal(html.split(DASHBOARD_CSP).length, 2, "the CSP line, once");
    assert.ok(!/<script|<link\b|@import|url\(/iu.test(html), "no script and nothing loaded from elsewhere");
    for (const [, href] of html.matchAll(/href="([^"]*)"/gu)) {
      if (href?.startsWith("#") === true) continue;
      if (href?.startsWith("https:") === true) assert.match(href, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/|rules\.sonarsource\.com\/)/u);
      else assert.ok(href !== undefined && !href.includes(":") && !href.includes(".."), `${href} stays beside the page`);
    }
  }
});

test("no page carries CSS of its own: no style element and no style attribute, one link to the shared stylesheet", () => {
  const voiced = nightPage(roughNight(), { wav: "morning-report-run-rough.wav", lines: ["Good morning."], seconds: 42 });
  for (const [html, stylesheet] of [...allPages(), [voiced, NIGHT_STYLESHEET_HREF] as const]) {
    assert.ok(!/<style/iu.test(html), "no style element");
    assert.ok(!/\sstyle\s*=/iu.test(html), "no style attribute");
    const head = html.slice(0, html.indexOf("</head>"));
    assert.ok(head.indexOf(DASHBOARD_CSP) < head.indexOf(`<link rel="stylesheet" href="${stylesheet}">`), "the CSP line comes first, then the stylesheet");
  }
  assert.equal(NIGHT_STYLESHEET_HREF, "../report.css", "a night page sits one folder below its runs folder");
  assert.equal(CREW_STYLESHEET_HREF, "report.css", "index.html sits in the runs folder");
});

test("a voice note's length comes from its WAV header, and an unreadable header gives none", () => {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + 64_000, 4);
  header.write("WAVE", 8, "latin1");
  header.write("fmt ", 12, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(64_000, 40);
  assert.equal(wavSeconds(Buffer.concat([header, Buffer.alloc(64_000)])), 2);
  assert.equal(wavSeconds(Buffer.concat([header, Buffer.alloc(16_000)])), 0.5, "a cut file counts the bytes it holds");
  assert.equal(wavSeconds(Buffer.from("not a wave file")), undefined);
  assert.ok(!nightPage(cleanNight(), { wav: "note.wav", lines: [] }).includes('class="length"'), "no length when it is not known");
});

/** The hero band of a page. */
const bandOf = (html: string): string => html.slice(html.indexOf('<header class="hero">'), html.indexOf("</header>"));

/** A part of a page by its h3 heading, up to the end of its section. */
const partOf = (html: string, title: string): string => {
  const start = html.indexOf(`<h3>${title}`);
  assert.ok(start >= 0, `part ${title}`);
  return html.slice(start, html.indexOf("</section>", start));
};

/** Every SVG label of a part as a box on its line: start and end from its anchor and the page's label width estimate. */
const labelBoxes = (part: string): { y: string; from: number; to: number; text: string }[] =>
  [...part.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/gu)].map(([, attributes = "", raw = ""]) => {
    const attribute = (name: string): string => new RegExp(`\\b${name}="([^"]*)"`, "u").exec(attributes)?.[1] ?? "";
    const text = raw.replace(/&(?:#x?[0-9a-f]+|[a-z]+);/giu, "_");
    const width = text.length * CHAR;
    const x = Number(attribute("x"));
    const anchor = attribute("text-anchor") || "start";
    const from = anchor === "middle" ? x - width / 2 : anchor === "end" ? x - width : x;
    return { y: attribute("y"), from, to: from + width, text };
  });

/** A night with merges one minute apart at both ends of a 50-hour log: the hour and pull request labels crowd. */
function crowdedNight(): LogLine[] {
  const night = new NightLog("run-crowded", "2026-12-15T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  for (let index = 0; index < 12; index += 1) night.job(index - 26, `A${index}`, S1481(`arrow/a${index}.py`), { kind: "merged", pr: 100 + index });
  for (let index = 0; index < 6; index += 1) night.job(3000 - 26 - index, `Z${index}`, S1481(`arrow/z${index}.py`), { kind: "merged", pr: 9000 + index });
  night.add(3000, "supervisor", "crew.stop", "window_closed");
  return night.lines;
}

const labelsOf = (html: string, pattern: RegExp): string[] => [...html.matchAll(pattern)].map(([, label]) => label ?? "");

test("the product's name is one constant: both heroes, both page titles, the Markdown heading, Slack and the briefing", () => {
  assert.equal(CREW_NAME, "Ewoibuilds Night Crew");
  const night = nightPage(roughNight());
  assert.ok(bandOf(night).includes(`<h1>${CREW_NAME}, night of 16 Dec 2026</h1>`), "the night page's eyebrow");
  assert.ok(night.includes(`<title>${CREW_NAME}, night of 16 Dec 2026</title>`), "the night page's title");
  const crew = crewPage();
  assert.ok(bandOf(crew).includes(`<h1>${CREW_NAME}</h1>`), "the dashboard's eyebrow");
  assert.ok(crew.includes(`<title>${CREW_NAME}</title>`), "the dashboard's title");
  assert.match(PAGE_CSS, /\.hero h1\{[^}]*text-transform:uppercase/u, "the eyebrow shows in capitals");
  for (const html of [night, crew]) {
    const text = visibleText(html);
    assert.equal(text.split("Night Crew").length, text.split(CREW_NAME).length, "the crew is never named without its full name");
  }
  const facts = reportFacts(roughNight(), "UTC", { links: LINKS });
  assert.ok(buildReport(roughNight(), "UTC", { links: LINKS }).startsWith(`# ${CREW_NAME}: Morning Report\n`), "the Markdown report's first heading");
  assert.equal(reportContent(facts, "window_closed", "x/morning-report.md").title, `${CREW_NAME}: Morning Report`, "the Slack report's title");
  assert.equal(reportContent(facts, "fatal", "x/morning-report.md").title, `${CREW_NAME} stop report: fatal`);
  assert.equal(voiceScript(facts)[0]?.text, `Good morning. This is the ${CREW_NAME} with your handover.`, "the briefing's opening line");
});

test("At a glance holds only the figures the hero band does not show", () => {
  for (const lines of NIGHTS) {
    const html = nightPage(lines);
    const hero = labelsOf(bandOf(html), /<dt>([^<]+)<\/dt>/gu);
    const tiles = labelsOf(partOf(html, "At a glance"), /<div class="label">([^<]+)<\/div>/gu);
    assert.deepEqual(tiles, ["Held for a person", "Critical", "Time on jobs", "Cost", "Behaviour check"]);
    for (const label of tiles) assert.ok(!hero.includes(label), `${label} is not in the hero`);
    assert.ok(!/behaviour/iu.test(bandOf(html)), "the behaviour check is shown once, in At a glance");
    for (const gone of ["Merged", "Parked", "Cost per merged fix", "SonarQube open before", "SonarQube open after"]) assert.ok(!tiles.includes(gone), `${gone} is shown once, in the hero`);
    assert.ok(!html.includes("<h3>SonarQube before and after"), "before and after are in the hero only");
    assert.ok(!html.includes("<h3>Needs you"), "one attention panel");
  }
  const crew = crewPage();
  const hero = labelsOf(bandOf(crew), /<dt>([^<]+)<\/dt>/gu);
  const tiles = labelsOf(partOf(crew, "At a glance"), /<div class="label">([^<]+)<\/div>/gu);
  assert.deepEqual(tiles, ["Cost per merged fix", "Critical lines"], "two tiles");
  assert.ok(tiles.every((label) => !hero.includes(label)));
});

/** A night with every kind of Needs-you line: a critical park, a park for a person, a held pull request, an open outage, main's red gate. */
function busyNight(): LogLine[] {
  const night = new NightLog("run-busy", "2026-12-19T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  night.add(1, "scout", "sonar.count", "40 open", { when: "before", open: 40, round: 1 });
  night.job(10, "C", S1481("arrow/c.py"), { kind: "parked", critical: true });
  night.job(50, "P", S1481("arrow/p.py"), { kind: "parked", park: "model_refused" });
  night.job(90, "H", S1481("arrow/h.py"), { kind: "held", pr: 31 });
  night.job(130, "M", S1481("arrow/m.py"), { kind: "merged", pr: 32 });
  night.add(157, "supervisor", "gate.main", "not_ok", { when: "after_merge", pr: 32, sha: "0123456789abcdef0123456789abcdef01234567", status: "ERROR" }, "M");
  night.add(200, "supervisor", "model.unavailable", "not reachable", { since: night.at(200) }, null, true);
  night.add(470, "scout", "sonar.count", "39 open", { when: "after", open: 39 });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night.lines;
}

test("the night page folds Needs you into Decide this morning: every Needs-you line appears exactly once, as its card shows it", () => {
  const busy = reportFacts(busyNight(), "UTC", { links: LINKS });
  // A line no flag was made from still gets a card of its own.
  const extra = { text: "A line only Needs you holds, with a <tag>" };
  const folded: ReportFacts = { ...busy, needsYou: { empty: false, items: [...busy.needsYou.items, extra] } };
  const kinds = busy.needsYou.items.map(({ text }) => text.split(" ").slice(0, 2).join(" "));
  assert.ok(busy.needsYou.items.length >= 5, kinds.join(" | "));
  for (const facts of [busy, folded, ...NIGHTS.map((lines) => reportFacts(lines, "UTC", { links: LINKS }))]) {
    const html = pageOf(facts);
    assert.ok(!html.includes("<h3>Needs you"), "no second attention panel");
    const panel = partOf(html, "Decide this morning");
    if (facts.needsYou.empty) continue;
    for (const { text } of facts.needsYou.items) {
      const flag = facts.charts.flags.find(({ need }) => need === text);
      if (flag?.links !== undefined) {
        // A grouped card leaves its Needs-you line out; its list names every item instead.
        assert.equal(html.split(escapeHtml(text)).length - 1, 0, `a grouped card has no Needs-you line: ${text}`);
        for (const { label } of flag.links) assert.ok(panel.includes(escapeHtml(label)), `listed: ${label}`);
        continue;
      }
      // A critical card's body leaves out "Critical: " and the title it starts with.
      const shown = escapeHtml(flag?.level === "critical" ? criticalBody(text, flag.title) : text);
      assert.equal(html.split(shown).length - 1, 1, `once on the page: ${text}`);
      assert.ok(panel.includes(shown), `in Decide this morning: ${text}`);
    }
  }
  const panel = partOf(pageOf(folded), "Decide this morning");
  assert.match(panel, /<div class="card flag serious"><div><span class="chip serious">[^]*?<\/span><\/div><div class="title">A line only Needs you holds, with a &lt;tag&gt;<\/div><\/div>/u);
  assert.match(panel, /Pull request 31 waits for you/u, "the flags stay");
});

test("timeline labels never overlap and stay readable at 1280 and 390 px wide, however crowded the night", () => {
  // The timeline SVGs scale as a whole, at least 720 px wide (narrower screens scroll), at most the 1120 px main column.
  const minWidth = Number(/\.wide\{min-width:(\d+)px\}/u.exec(PAGE_CSS)?.[1]);
  const mainWidth = Number(/main\{max-width:(\d+)px/u.exec(PAGE_CSS)?.[1]);
  assert.ok(minWidth > 0 && mainWidth > 0);
  for (const viewport of [1280, 390]) {
    const drawn = Math.max(minWidth, Math.min(viewport, mainWidth) - 2 * 24);
    const px = (LABEL * drawn) / W;
    assert.ok(px >= 11 && px <= 24, `labels are ${px.toFixed(1)} px at ${viewport} px wide`);
  }
  for (const lines of [...NIGHTS, crowdedNight()]) {
    const html = nightPage(lines);
    for (const title of ["The night", "Agent lanes"]) {
      const part = partOf(html, title);
      const svg = part.slice(part.indexOf('<svg class="wide"'), part.indexOf("</svg>") + 6);
      assert.ok(svg.length > 6, `${title} has its drawing`);
      const boxes = labelBoxes(svg);
      for (const box of boxes) assert.ok(box.from >= 0 && box.to <= W, `${title}: "${box.text}" stays inside the drawing (${box.from.toFixed(0)} to ${box.to.toFixed(0)})`);
      const byLine = new Map<string, typeof boxes>();
      for (const box of boxes) byLine.set(box.y, [...(byLine.get(box.y) ?? []), box]);
      for (const [y, line] of byLine) {
        const sorted = [...line].sort((a, b) => a.from - b.from);
        for (let index = 1; index < sorted.length; index += 1) {
          const [before, after] = [sorted[index - 1], sorted[index]];
          assert.ok(before !== undefined && after !== undefined && after.from >= before.to, `${title}: "${before?.text}" and "${after?.text}" overlap at y ${y}`);
        }
      }
    }
  }
  const crowded = partOf(nightPage(crowdedNight()), "The night");
  const shown = labelBoxes(crowded).map(({ text }) => text);
  assert.ok(shown.includes("PR 100"), "the first pull request keeps its label");
  assert.ok(!shown.includes("PR 101"), "a label too close to the one before it is left out");
  assert.match(crowded, /<title>[^<]*merged: PR 101<\/title>/u, "a label left out keeps its mark's title");
});

/** A brand file exactly as the owner gave it. */
const brandAsGiven = (name: string): string => readFileSync(join(BRAND_FOLDER, name), "utf8").trim();

test("both pages inline the owner's logo as given: the logo above the kicker, the mark in the footer, the favicon as data", () => {
  const logo = brandAsGiven("horizontal-dark.svg");
  const mark = brandAsGiven("mark-dark.svg");
  assert.ok(logo.startsWith("<svg ") && mark.startsWith("<svg "));
  assert.deepEqual([LOGO, MARK, FAVICON], [logo, mark, brandAsGiven("favicon.svg")], "read whole, never redrawn");
  for (const html of [nightPage(roughNight()), crewPage()]) {
    assert.ok(bandOf(html).includes(`<div class="wrap"><div class="brand">${logo}</div><h1>`), "the logo first, at the top left, above the kicker");
    assert.equal(html.split(logo).length, 2, "the logo once");
    assert.ok(!/<img\b/iu.test(html), "inlined, never an img");
    const footer = `<footer class="brand-footer"><span class="mark" aria-hidden="true">${mark}</span><p>${CREW_NAME}, by Ewoi Builds</p><p class="motto">Learn. Build. Ship.</p></footer>`;
    assert.ok(html.includes(`</main>\n${footer}\n</body>`), "the brand footer closes the page");
    const icon = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(brandAsGiven("favicon.svg"))}">`;
    assert.ok(html.indexOf(icon) > html.indexOf(DASHBOARD_CSP) && html.indexOf(icon) < html.indexOf("</head>"), "the favicon as a data: icon in the head");
  }
  // At least 120 px wide at every width, with clear space of a fifth of the mark's height (the 100-unit-high viewBox) on every side.
  const widths = [...PAGE_CSS.matchAll(/\.brand svg\{[^}]*?width:(\d+)px/gu)].map(([, width]) => Number(width));
  assert.ok(widths.length >= 2 && widths.every((width) => width >= 120), widths.join(" "));
  const padding = Number(/\.brand\{[^}]*?padding:(\d+)px/u.exec(PAGE_CSS)?.[1]);
  for (const width of widths) assert.ok(padding >= ((width * 100) / 477.05) / 5, `clear space ${padding} px at ${width} px`);
});

test("a brand file that is missing or holds anything but plain shapes is left out", () => {
  const folder = mkdtempSync(join(tmpdir(), "brand-"));
  try {
    writeFileSync(join(folder, "ok.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>\n');
    writeFileSync(join(folder, "script.svg"), '<svg><script>alert(1)</script></svg>');
    writeFileSync(join(folder, "link.svg"), '<svg><a href="https://example.com"><rect/></a></svg>');
    writeFileSync(join(folder, "handler.svg"), '<svg onload="alert(1)"></svg>');
    writeFileSync(join(folder, "two.svg"), "<p>x</p><svg></svg>");
    assert.equal(brandFile("ok.svg", folder), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
    for (const name of ["script.svg", "link.svg", "handler.svg", "two.svg", "missing.svg"]) assert.equal(brandFile(name, folder), "", name);
    // The opening tag and the closing tag, checked as plain text.
    const kept: Record<string, string> = {
      "spaced.svg": "  <svg viewBox=\"0 0 1 1\"><rect/></svg>\n",
      "newline.svg": "<svg\nviewBox=\"0 0 1 1\"></svg>",
      "bare.svg": "<svg></svg>",
    };
    const dropped: Record<string, string> = {
      "other-tag.svg": "<svgx></svgx>",
      "self-closed.svg": "<svg/>",
      "unclosed.svg": "<svg><rect/>",
      "trailing.svg": "<svg></svg><p>x</p>",
      "leading.svg": "x<svg></svg>",
      "empty.svg": "",
      "short.svg": "<svg</svg>",
    };
    for (const [name, text] of Object.entries({ ...kept, ...dropped })) writeFileSync(join(folder, name), text);
    for (const [name, text] of Object.entries(kept)) assert.equal(brandFile(name, folder), text.trim(), name);
    for (const name of Object.keys(dropped)) assert.equal(brandFile(name, folder), "", name);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the owner's five brand files all pass the plain-shape check as they are", () => {
  for (const name of ["favicon.svg", "horizontal-dark.svg", "horizontal-light.svg", "mark-dark.svg", "mark-light.svg"]) {
    const text = brandAsGiven(name);
    assert.ok(text.length > 0, name);
    assert.equal(brandFile(name), text, name);
  }
});

test("no figure on a tile, in the hero or in a big number is cut off: each value wraps instead of clipping to one line", () => {
  const rules = [...PAGE_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].filter(([, selectors = ""]) => /\.value\b/u.test(selectors));
  assert.ok(rules.length >= 3, "the tile, hero and big values are styled");
  for (const [, selectors = "", body = ""] of rules) {
    assert.ok(!/text-overflow|line-clamp|white-space:\s*(?:nowrap|pre)\b|overflow(?:-x)?:\s*(?:hidden|clip)/u.test(body), `${selectors.trim()} clips its value: ${body}`);
  }
  assert.ok(!/text-overflow:\s*ellipsis/u.test(PAGE_CSS), "no ellipsis anywhere on the pages");
  assert.match(PAGE_CSS, /\.tile \.value\{[^}]*overflow-wrap:anywhere/u, "a long tile value wraps");
  const tileValues = (html: string): string[] => [...html.matchAll(/<div class="tile"><div class="label">[^<]*<\/div><div class="value">([^<]*)<\/div>/gu)].map(([, value = ""]) => value);
  const night = tileValues(nightPage(roughNight()));
  assert.ok(night.some((value) => /^\d+(?:\.\d+)? h working$/u.test(value)), `the time on jobs in full: ${night.join(" | ")}`);
  assert.ok(tileValues(crewPage()).length > 0, "the crew page has tiles too");
});

test("the kicker's lime square sits on the kicker's first line when the kicker wraps", () => {
  for (const heading of [".hero h1", ".group>h2"]) {
    const at = PAGE_CSS.indexOf(`\n${heading}{`);
    const body = PAGE_CSS.slice(at, PAGE_CSS.indexOf("}", at));
    assert.match(body, /display:flex;align-items:flex-start/u, `${heading} keeps the square at the top`);
    const font = /font:\d+ (\d+)px\/([\d.]+)/u.exec(body);
    const firstLine = Number(font?.[1]) * Number(font?.[2]);
    const offset = Number(new RegExp(`${heading.replace(".", "\\.")}::before\\{margin-top:(\\d+)px\\}`, "u").exec(PAGE_CSS)?.[1]);
    assert.ok(Math.abs(offset + 4 - firstLine / 2) <= 1, `${heading}: the 8 px square ${offset} px down, centred on a ${firstLine} px first line`);
  }
});

test("no external address appears in either page apart from the GitHub and SonarQube links", () => {
  let links = 0;
  for (const html of [...NIGHTS.map((lines) => nightPage(lines)), crewPage()]) {
    // An SVG's namespace names a format, not a place: nothing is fetched from it.
    const text = html.replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
    const found = [...text.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'<>)]*/giu)].map(([url]) => url);
    links += found.length;
    for (const url of found) assert.match(url, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/|rules\.sonarsource\.com\/)/u, url);
    assert.ok(!/@font-face|@import|url\(/iu.test(html), "no font or file is loaded");
  }
  assert.ok(links > 0, "the pages still link to their hosts");
});

test("the stylesheet keeps to the palette: one lime accent never behind text, calm status tones, the brand fonts, no glow", () => {
  const brandColours = ["#0B0F19", "#1F2937", "#F8FAF4", "#C6FF00", "#94A3B8"];
  const chartTints = ["#C9CBBE", "#64748B"];
  const statusTones = ["#6CC59A", "#E2B866", "#E3976F", "#E07070"];
  const allowed = new Set([...brandColours, ...chartTints, ...statusTones]);
  const css = REPORT_CSS;
  for (const [hex] of css.matchAll(/#[0-9a-f]{3,8}\b/giu)) assert.ok(allowed.has(hex.toUpperCase()), `${hex} is outside the palette`);
  for (const [, r, g, b] of css.matchAll(/rgba?\((\d+),\s*(\d+),\s*(\d+)/gu)) {
    const hex = `#${[r, g, b].map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
    assert.ok(hex === "#F8FAF4" || hex === "#0B0F19", `rgba of ${hex}: only cream or charcoal tints`);
  }
  assert.ok(!/(?<![\w-])(white|black|red|green|blue|orange|purple|yellow|gr[ae]y)(?![\w-])|hsla?\(|oklch\(/iu.test(css), "no named or other colour");
  assert.ok(css.includes("--accent:#C6FF00") && css.includes("--bg:#0B0F19") && css.includes("--card:#1F2937") && css.includes("--fg:#F8FAF4"));
  for (const tone of ["good", "warning", "serious", "critical"]) assert.match(css, new RegExp(`--${tone}:#(?!C6FF00)[0-9A-F]{6}`, "u"), `${tone} is a calm tone, never lime`);
  // Lime behind something only where there is no text: the shards and the small square markers. The meter's bar is an SVG fill.
  for (const [, selectors = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (!/background[^;:]*:[^;}]*(var\(--accent\)|var\(--c3\)|#C6FF00)/iu.test(body)) continue;
    for (const selector of selectors.split(",")) assert.match(selector.trim(), /::before$|^\.shard\.s[23]$/u, `lime behind ${selector.trim()}`);
  }
  assert.equal([...css.matchAll(/gradient\(/gu)].length, 1, "one gradient: the shard fading lime to charcoal");
  assert.match(css, /\.shard\.s2\{[^}]*linear-gradient\(200deg,var\(--accent\)[^,]*,var\(--bg\)/u);
  assert.match(css, /\.shard\{[^}]*clip-path:polygon\(/u, "diagonal shards cut with clip-path");
  assert.ok(!/radial-gradient|text-shadow|drop-shadow/u.test(css), "no star dots and no glow");
  assert.match(css, /:focus-visible\{outline:3px solid var\(--accent\);outline-offset:2px;box-shadow:0 0 0 2px var\(--bg\)/u, "a 3 px lime focus ring with charcoal around it");
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{html\{scroll-behavior:auto\}/u);
  assert.ok(css.includes("--display:'Space Grotesk', 'Inter', system-ui, sans-serif;--sans:'Inter', system-ui, sans-serif;--mono:'JetBrains Mono', ui-monospace, monospace"));
  assert.ok(!/ui-serif|Georgia|Cambria|Times/u.test(css), "the serif headline is gone");
  assert.match(css, /\.hero \.headline\{font:700 [^}]*var\(--display\);letter-spacing:-\.02em/u);
  assert.match(css, /\.figures \.value\{font:700 [^}]*var\(--display\);letter-spacing:-\.02em/u);
  assert.match(css, /\.figures>div\{background:var\(--card\);border-radius:16px/u, "the figures on graphite cards");
  assert.match(css, /\.hero h1\{[^}]*var\(--mono\)[^}]*text-transform:uppercase/u, "the kicker in mono capitals");
  for (const [, radius] of css.matchAll(/\.(?:card|tile|run|tablecard|figures>div)\{[^}]*border-radius:(\d+)px/gu)) assert.ok(Number(radius) >= 14 && Number(radius) <= 16, radius);
  assert.match(css, /\.chip\{[^}]*border-radius:999px/u, "pill chips");
});

test("the hero reads kicker, run line, headline with its key number in lime, status pill and figures; the tabs mark the active section", () => {
  for (const [html, sections] of [[nightPage(roughNight()), NIGHT_SECTIONS], [crewPage(), CREW_SECTIONS]] as const) {
    const band = bandOf(html);
    const at = ['class="brand"', "<h1>", '<p class="sub">', '<p class="headline">', '<p class="status">', '<dl class="figures">'].map((part) => band.indexOf(part));
    assert.ok(at.every((place, index) => place > 0 && (index === 0 || place > (at[index - 1] ?? 0))), at.join(" "));
    assert.ok(band.startsWith('<header class="hero"><div class="shards" aria-hidden="true"><span class="shard s1"></span><span class="shard s2"></span><span class="shard s3"></span></div>'), "three empty shards, hidden from screen readers");
    const headline = /<p class="headline">(.*?)<\/p>/u.exec(band)?.[1] ?? "";
    assert.equal([...headline.matchAll(/<span class="key">/gu)].length, 1, headline);
    assert.match(headline, /<span class="key">\d+(?:\.\d+)?<\/span>/u);
    const [first] = sections;
    assert.ok(html.includes(`<nav class="sections" aria-label="Sections of this page"><ul><li><a href="#${first?.id}">`), "the first tab is the first list item");
    for (const { id } of sections) assert.ok(REPORT_CSS.includes(`body:has(#${id}:target) .sections a[href='#${id}']`), id);
  }
  // One rule in the shared stylesheet: the first tab until a section is chosen, then the chosen one, with a lime underline.
  const rule = REPORT_CSS.split("\n").filter((line) => line.includes(":target"));
  assert.equal(rule.length, 1, rule.join("\n"));
  assert.ok(rule[0]?.startsWith("body:not(:has(.group:target)) .sections li:first-child>a,"), "the first tab is active until a section is chosen");
  assert.match(rule[0] ?? "", /\]\{border-bottom-color:var\(--accent\)\}$/u, "a lime underline");
  assert.equal([...(rule[0] ?? "").matchAll(/body:has\(#rules:target\)/gu)].length, 1, "an id both pages use, once");
  assert.ok(REPORT_CSS.startsWith(PAGE_CSS.trimStart()), "the page stylesheet, then the tab rule");
  const words = escapeHtml("Critical first: the crew hit an error at 00:30 UTC on python:S1481 for $1.20 in run-7; it's fixed 3 issues and merged 2.");
  assert.equal(markKeyNumber(words), words.replace("fixed 3", 'fixed <span class="key">3</span>'), "not a time, a rule id, money, an id or an entity");
  assert.equal(markKeyNumber("Nothing merged tonight."), "Nothing merged tonight.");
  assert.equal(markKeyNumber("The crew merged 12.5 fixes"), 'The crew merged <span class="key">12.5</span> fixes');
  assert.equal(activeTabCss([{ id: "a b{", label: "x" }]), "", "an id that is not a plain name writes no CSS");
  assert.ok(!activeTabCss([{ id: "ok", label: "x" }, { id: "a b{", label: "y" }]).includes("a b{"), "only plain names reach the stylesheet");
  assert.equal(activeTabCss([]), "");
});

test("the layout holds at 390, 768 and 1280 px: only the tab row scrolls sideways, the shards stay clear of text", () => {
  assert.match(PAGE_CSS, /body\{[^}]*overflow-x:hidden/u, "the page never scrolls sideways");
  assert.match(PAGE_CSS, /\.sections ul\{[^}]*overflow-x:auto/u, "the tabs scroll sideways on a phone");
  assert.match(PAGE_CSS, /\.hero\{[^}]*overflow:hidden/u, "the shards never widen the page");
  assert.match(PAGE_CSS, /\.hero h1,\.hero \.sub\{padding-right:var\(--shards\)\}/u, "the kicker and the run line keep clear of the shards");
  const shardHeight = Number(/\.shards\{[^}]*height:(\d+)px/u.exec(PAGE_CSS)?.[1]);
  const wrapTop = Number(/\.hero \.wrap\{[^}]*padding:(\d+)px/u.exec(PAGE_CSS)?.[1]);
  // The headline starts below the logo (168 px wide, 100/477.05 of that high, 8 px clear space each side), the kicker and the run line.
  const headlineTop = wrapTop + (168 * 100) / 477.05 + 16 + 16 + 18 + 8 + 21 + 28;
  assert.ok(shardHeight < headlineTop, `the shards (${shardHeight} px) end above the headline (${headlineTop.toFixed(0)} px)`);
  const phone = /@media \(max-width:600px\)\{([^\n]*)/u.exec(PAGE_CSS)?.[1] ?? "";
  assert.match(phone, /--shards:132px\}\.shards\{height:72px\}/u, "small shards on a phone, above the kicker");
  assert.match(PAGE_CSS, /@media \(max-width:720px\)\{\.figures\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/u, "two figures to a row on a tablet or phone");
});
