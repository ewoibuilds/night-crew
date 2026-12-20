import assert from "node:assert/strict";
import { buildBlocks } from "../../src/notify/blocks.js";
import { reportContent } from "../../src/notify/messages.js";
import { buildComic, comicPanels } from "../../src/report/comic.js";
import { buildDashboard } from "../../src/report/dashboard.js";
import { buildReport, reportFacts, type ReportFacts } from "../../src/report/morning-report.js";
import { closingLine, flagsToCheck } from "../../src/report/night-charts.js";
import { NOTHING_NEEDS_YOU } from "../../src/report/night-story.js";
import { CALM_SIGN_OFF, speakable, transcriptOf, voiceScript } from "../../src/report/voice.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { createMask } from "../../src/runlog/mask.js";
import { blocksOf, type Received } from "../fakes/slack-server.js";

/** Every form of "nothing needs you" a report could print. */
export const NOTHING_FOR_YOU = /nothing needs you|nobody woken|go get (?:a )?coffee|nothing to check/iu;

/** The names of the crew's log events. No report text prints one. */
export const EVENT_NAME =
  /\b(?:model\.(?:unavailable|reachable|wait)|job\.(?:stalled|state)|invariant\.broken|crew\.(?:start|stop|incident|down|alive|resumed|idle)|merges\.held_by_crew|gate\.main|step\.done|mailbox\.rebuilt|processes\.(?:alive|stopped)|limit\.reached|round\.(?:start|wait)|scout\.wait|log\.repaired|sonar\.count)\b/u;

/** One night as each reader gets it: the Markdown report, the night page, the comic, the voice script and Slack. */
export interface ReportViews {
  readonly facts: ReportFacts;
  readonly markdown: string;
  readonly page: string;
  readonly comic: string;
  /** The words of the comic's end panel. */
  readonly comicEnd: string;
  readonly voice: string;
  /** The voice note's closing line, read by the Supervisor. */
  readonly voiceClosing: string;
  /** The text of every Slack block, one line each. */
  readonly slack: string;
}

export function reportViews(lines: readonly LogLine[], runId = lines[0]?.run_id ?? "night"): ReportViews {
  const mask = createMask();
  const facts = reportFacts(lines, "UTC", { runId });
  const markdown = buildReport(lines, "UTC", { runId });
  const page = buildDashboard(facts, { timeZone: "UTC", links: {}, mask, markdownFile: `2026-12-18/morning-report-${runId}.md` });
  const comic = buildComic(facts, { timeZone: "UTC", mask });
  const comicEnd = comicPanels(facts, { timeZone: "UTC", mask }).find(({ kind }) => kind === "end")?.words ?? "";
  const script = voiceScript(facts, mask);
  const voiceClosing = script.findLast(({ agent }) => agent === "Supervisor")?.text ?? "";
  const content = reportContent(facts, "window_closed", `2026-12-18/morning-report-${runId}.md`);
  const body = JSON.parse(buildBlocks({ kind: "morning_report", content, runId, time: "2026-12-18T06:00:00.000Z" }, mask)) as Received["body"];
  const slack = blocksOf({ body })
    .flatMap(({ text }) => (text?.text ?? "").split("\n"))
    .join("\n");
  return { facts, markdown, page, comic, comicEnd, voice: transcriptOf(script), voiceClosing, slack };
}

/** The lines of one Markdown section, by its title. */
const sectionOf = (markdown: string, title: string): string => {
  const start = markdown.search(new RegExp(`^## \\d+\\. ${title}$`, "mu"));
  if (start < 0) return "";
  const rest = markdown.slice(start).split("\n").slice(1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return rest.slice(0, end < 0 ? undefined : end).join("\n");
};

/** Markdown and Slack escapes taken out, so a text can be compared with the facts. */
const unescaped = (text: string): string => text.replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/gu, "$1").replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">");

/**
 * Builds every view of a night and asserts they agree on whether anything needs you: the facts' Needs-you list, the
 * Markdown section, the headline, the flags of Decide this morning (and Flags now, the same flags), the comic's end
 * panel, the voice note's closing line and the Slack report. None says "nothing needs you" while the list holds an
 * item, and no text names a log event. Returns the views for more checks.
 */
export function assertReportsAgree(lines: readonly LogLine[], needsYou: boolean): ReportViews {
  const views = reportViews(lines);
  const { facts, markdown, page, comic, comicEnd, voice, voiceClosing, slack } = views;
  const items = facts.needsYou.items.map(({ text }) => text);
  assert.equal(!facts.needsYou.empty, needsYou, `Needs you: ${items.join(" | ")}`);
  const closing = closingLine(facts);
  const toCheck = flagsToCheck(facts.charts.flags);
  const needs = sectionOf(markdown, "Needs you");

  for (const [name, text] of Object.entries({ markdown, page, comic, voice, slack, headline: facts.headline })) {
    assert.doesNotMatch(unescaped(text), EVENT_NAME, `${name} names a log event`);
  }

  if (needsYou) {
    for (const [name, text] of Object.entries({ markdown, page, comic, voice, slack, headline: facts.headline, closing })) {
      assert.doesNotMatch(unescaped(text), NOTHING_FOR_YOU, `${name} says nothing needs you beside: ${items.join(" | ")}`);
    }
    assert.ok(toCheck.length > 0, "a flag of Decide this morning names what needs you");
    assert.ok(!facts.charts.flags.some(({ level }) => level === "good"), "no good flag beside an item that needs you");
    assert.match(facts.headline, /\b\d+ things? needs? you\b|\bthings? to check\b/u, facts.headline);
    for (const item of items) {
      assert.ok(unescaped(needs).includes(item), `the Markdown Needs you lists: ${item}`);
      assert.ok(unescaped(slack).includes(item), `Slack lists: ${item}`);
    }
  } else {
    assert.equal(facts.needsYou.items[0]?.text, NOTHING_NEEDS_YOU);
    assert.ok(unescaped(needs).includes(NOTHING_NEEDS_YOU), "the Markdown Needs you is empty");
    assert.ok(unescaped(slack).includes(NOTHING_NEEDS_YOU), "the Slack Needs you is empty");
  }
  // The comic's end panel and the voice note's closing line are the closing line, and the closing line names the
  // first flag to check whenever there is one.
  assert.ok(comicEnd.endsWith(closing), `comic end: ${comicEnd}`);
  // The briefing's sign-off says the calm closing line in words for the ear, and any other closing line as it is.
  assert.equal(voiceClosing, closing === NOTHING_NEEDS_YOU ? CALM_SIGN_OFF : speakable(closing).replace(/^./u, (first) => first.toUpperCase()));
  if (toCheck.length > 0) assert.notEqual(closing, NOTHING_NEEDS_YOU);
  return views;
}
