import assert from "node:assert/strict";
import { test } from "node:test";
import { reportContent } from "../../src/notify/messages.js";
import { comicPanels, framesHeading } from "../../src/report/comic.js";
import { buildCrewDashboard, CREW_SECTIONS, type RunEntry } from "../../src/report/crew-dashboard.js";
import { CREW_NAME } from "../../src/report/crew-name.js";
import { buildDashboard, NIGHT_SECTIONS } from "../../src/report/dashboard.js";
import { DASHBOARD_CSP, escapeHtml, PAGE_CSS, type NavItem } from "../../src/report/html.js";
import { buildReport, reportFacts, wavSeconds, type ReportFacts } from "../../src/report/morning-report.js";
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

const crewPage = (): string => buildCrewDashboard(NIGHTS.map(entry), { mask: createMask(), timeZone: "UTC", links: LINKS });

/** The text a person can see or hear: every text node (the style sheet left out) and the aria labels, alt text and titles. */
function visibleText(html: string): string {
  const page = html.replace(/<style>[\s\S]*?<\/style>/u, "");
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

test("the CSP line is unchanged, no script, and links go only to the three allowed hosts", () => {
  assert.equal(DASHBOARD_CSP, `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'">`);
  for (const html of [...NIGHTS.map((lines) => nightPage(lines)), crewPage()]) {
    assert.equal(html.split(DASHBOARD_CSP).length, 2, "the CSP line, once");
    assert.ok(!/<script|<link\b|@import|url\(/iu.test(html), "no script and nothing loaded from elsewhere");
    for (const [, href] of html.matchAll(/href="([^"]*)"/gu)) {
      if (href?.startsWith("#") === true) continue;
      if (href?.startsWith("https:") === true) assert.match(href, /^https:\/\/(github\.com\/owner\/fork\/|sonarcloud\.io\/|rules\.sonarsource\.com\/)/u);
      else assert.ok(href !== undefined && !href.includes(":") && !href.includes(".."), `${href} stays beside the page`);
    }
  }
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

test("the night page folds Needs you into Decide this morning: every Needs-you line appears exactly once", () => {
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
      const shown = escapeHtml(text);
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
