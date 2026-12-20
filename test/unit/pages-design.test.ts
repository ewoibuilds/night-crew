import assert from "node:assert/strict";
import { test } from "node:test";
import { comicPanels, framesHeading } from "../../src/report/comic.js";
import { buildCrewDashboard, CREW_SECTIONS, type RunEntry } from "../../src/report/crew-dashboard.js";
import { buildDashboard, NIGHT_SECTIONS } from "../../src/report/dashboard.js";
import { DASHBOARD_CSP, type NavItem } from "../../src/report/html.js";
import { reportFacts, wavSeconds } from "../../src/report/morning-report.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { createMask } from "../../src/runlog/mask.js";
import { cleanNight, restartNight, roughNight } from "../support/night-logs.js";

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };
const NIGHTS = [cleanNight(), roughNight(), restartNight()];

const nightPage = (lines: readonly LogLine[], voice?: { wav: string; lines: string[]; seconds?: number }): string =>
  buildDashboard(reportFacts(lines, "UTC", { links: LINKS }), {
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
    assert.equal([...html.matchAll(/<p class="cap">/gu)].length, count, "one caption per frame");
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
