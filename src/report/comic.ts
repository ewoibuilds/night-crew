/**
 * The night as a comic strip: 4 to 6 panels in time order, each a scene with one or two of the crew and a speech
 * bubble. Panels are chosen by fixed rules from the report's facts; every time, number and name comes from the facts,
 * every other word is a fixed phrase. A small bank of phrasings per panel is picked by the run id, so nights differ but
 * one night is always drawn the same. No script, no link, no external reference: plain shapes and escaped text.
 */
import { BRAND, escapeHtml, FONTS } from "./html.js";
import { localTime } from "./local-time.js";
import type { ReportFacts } from "./morning-report.js";
import { closingLine } from "./night-charts.js";
import { sonarAgrees } from "./night-story.js";

export type ComicAgent = "scout" | "planner" | "fixer" | "verifier" | "gate" | "reviewer" | "watchdog";

export type PanelKind = "start" | "plan" | "merge" | "refusal" | "outage" | "restart" | "streak" | "quiet" | "nothing_merged" | "end";

/** One panel, its words unescaped. */
export interface ComicPanel {
  readonly kind: PanelKind;
  readonly title: string;
  readonly cast: readonly ComicAgent[];
  readonly speaker: ComicAgent;
  readonly words: string;
  /** A small line under the scene, such as the file a merge fixed. */
  readonly note?: string;
  /** The gate's light, when the gate is in the scene. */
  readonly light?: "green" | "amber" | "red";
}

export interface ComicOptions {
  readonly timeZone?: string;
  /** Applied to every value from the facts before it is escaped. */
  readonly mask?: (text: string) => string;
}

/** The strip's colours: the brand's, and cream and slate tints for the characters. Lime only for the name tags. */
export const STRIP = {
  frame: BRAND.graphite,
  bubble: BRAND.charcoal,
  ink: BRAND.charcoal,
  text: BRAND.cream,
  label: BRAND.slate,
  tag: BRAND.lime,
  ground: "#64748B",
  prop: "#C9CBBE",
} as const;

/** The short name on the drawing, and the name in the text version. Each body keeps its shape, in a cream or slate tint. */
export const AGENTS: Readonly<Record<ComicAgent, { readonly label: string; readonly name: string; readonly colour: string }>> = {
  scout: { label: "Scout", name: "Scout", colour: BRAND.slate },
  planner: { label: "Planner", name: "Planner", colour: "#A8AB9C" },
  fixer: { label: "Tirion", name: "Tirion, the Fixer", colour: "#C9CBBE" },
  verifier: { label: "Verifier", name: "Verifier", colour: "#7F8DA3" },
  gate: { label: "Gate", name: "the SonarQube gate", colour: "#64748B" },
  reviewer: { label: "Reviewer", name: "Reviewer", colour: "#B7BAAA" },
  watchdog: { label: "Watchdog", name: "Watchdog", colour: "#8A8D7E" },
};

/** Panel size, in SVG units. A row of six panels is 1200 wide; the strip is 360 tall. */
export const PANEL = { width: 190, height: 340, step: 200, top: 10, stripHeight: 360 } as const;
export const MAX_PANELS = 6;
/** Pacing waits of at least this long in all make a quiet stretch. */
export const QUIET_MS = 30 * 60_000;

/** The gate's lamp in the pages' calm status tones. */
const LIGHT = { green: "#6CC59A", amber: "#E2B866", red: "#E07070" } as const;
const INK = STRIP.ink;
const EYE = BRAND.cream;

/** A stable pick from a bank, by the run id and the panel's kind. */
export function pick<T>(bank: readonly T[], runId: string, kind: string): T {
  let hash = 2166136261;
  for (const char of `${runId}\n${kind}`) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const chosen = bank[hash % bank.length];
  if (chosen === undefined) throw new Error("An empty phrase bank.");
  return chosen;
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

interface Placed {
  readonly at: number;
  readonly panel: ComicPanel;
}

/** The panels of a night, in time order, from fixed rules. */
export function comicPanels(facts: ReportFacts, options: ComicOptions = {}): ComicPanel[] {
  const mask = options.mask ?? ((text: string): string => text);
  const v = (value: unknown): string => mask(String(value ?? "")).replace(/\s+/gu, " ").trim();
  const clock = (iso: string | undefined, fallback: string): string => {
    if (iso === undefined || Number.isNaN(Date.parse(iso))) return fallback;
    return localTime(iso, options.timeZone).split(" ", 1)[0] ?? fallback;
  };
  const clockMs = (ms: number): string => clock(new Date(ms).toISOString(), "");
  const say = <T>(bank: readonly ((value: T) => string)[], kind: string, value: T): string => pick(bank, facts.runId, kind)(value);
  const startIso = facts.window?.start;
  const endIso = facts.window?.end ?? facts.stop?.time;
  const startMs = startIso === undefined ? Number.NEGATIVE_INFINITY : Date.parse(startIso);
  const endMs = endIso === undefined ? Number.POSITIVE_INFINITY : Date.parse(endIso);
  const placed: Placed[] = [];

  const open = facts.openBefore === undefined ? "Open issues: not counted" : plural(facts.openBefore, "open issue");
  placed.push({
    at: Number.NEGATIVE_INFINITY,
    panel: {
      kind: "start",
      title: "The start",
      cast: ["scout", "planner"],
      speaker: "scout",
      words: say(
        [
          (t: string) => `${t}. ${open}. Picking the safe ones.`,
          (t: string) => `${t}. ${open}. Safe ones first, the rest can wait.`,
          (t: string) => `${t}. ${open} on the board. We pick the safe ones.`,
        ],
        "start",
        clock(startIso, "At the start"),
      ),
    },
  });

  const [first] = [...facts.changes].sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
  if (first === undefined) {
    placed.push({
      at: endMs - 0.5,
      panel: {
        kind: "nothing_merged",
        title: "Nothing merged",
        cast: ["gate", "verifier"],
        speaker: "gate",
        light: "red",
        words: say(
          [
            () => "Nothing merged tonight. The gate stays shut until it is sure.",
            () => "No merge tonight. A shut gate is still a working gate.",
            () => "Nothing went in tonight. Better shut than sorry.",
          ],
          "nothing_merged",
          undefined,
        ),
      },
    });
  } else {
    const pr = first.pr === undefined ? v(first.prText) : String(first.pr);
    const t = clock(first.mergedAt, "Later");
    placed.push({
      at: Date.parse(first.mergedAt),
      panel: {
        kind: "merge",
        title: "First merge",
        cast: ["verifier", "gate"],
        speaker: "verifier",
        light: "green",
        note: v(first.file),
        words: say(
          [
            () => `Gate is green on the exact commit. Merging pull request ${pr}.`,
            () => `${t}. Green on the exact commit. Pull request ${pr} goes in.`,
            () => `${t}. The gate reads green on that very commit. Merging pull request ${pr}.`,
          ],
          "merge",
          undefined,
        ),
      },
    });
  }

  const worst = worstMoment(facts, v, clock, clockMs, say);
  if (worst !== undefined) placed.push(worst);

  const pacing = facts.timeline.filter(({ kind, wait }) => kind === "wait" && wait === "pacing");
  const pacingMs = pacing.reduce((sum, { ms, endMs: to }) => sum + Math.max(0, (to ?? ms) - ms), 0);
  const longest = pacing.reduce<(typeof pacing)[number] | undefined>(
    (best, span) => (best === undefined || (span.endMs ?? span.ms) - span.ms > (best.endMs ?? best.ms) - best.ms ? span : best),
    undefined,
  );
  if (pacingMs >= QUIET_MS && longest !== undefined) {
    const minutes = Math.round(pacingMs / 60_000);
    placed.push({
      at: longest.ms,
      panel: {
        kind: "quiet",
        title: "A quiet stretch",
        cast: ["planner", "watchdog"],
        speaker: "planner",
        words: say(
          [
            () => "Pacing. Nobody merges in a hurry.",
            () => `${minutes} minutes of pacing. Nobody merges in a hurry.`,
            () => `${clockMs(longest.ms)}. We wait on purpose. Nobody merges in a hurry.`,
          ],
          "quiet",
          undefined,
        ),
      },
    });
  }

  const merged = new Set(facts.changes.map(({ prText }) => prText)).size;
  // The same flags as the headline: a flag title can hold a value from the log, so it is masked like one.
  const needs = v(closingLine(facts));
  // "Fixed" only when SonarQube's before and after reads agree, as in the headline.
  const tally = sonarAgrees(facts.fixed, facts.openBefore, facts.openAfter) ? `${facts.fixed} fixed, ${merged} merged` : `${plural(facts.fixed, "fix", "fixes")} merged`;
  const parkedWords = `${facts.parked} parked`;
  placed.push({
    at: Number.POSITIVE_INFINITY,
    panel: {
      kind: "end",
      title: "The end",
      cast: ["fixer", "watchdog"],
      speaker: "watchdog",
      words: say(
        [
          (t: string) => `${t}. Tally: ${tally}, ${parkedWords}. ${needs}`,
          (t: string) => `${t}. That is the night: ${tally}, ${parkedWords}. ${needs}`,
          (t: string) => `${t}. Done: ${tally}, ${parkedWords}. ${needs}`,
        ],
        "end",
        clock(endIso, "At the end"),
      ),
    },
  });

  if (placed.length < 4) {
    const { merged: m, held, parked, skipped, superseded, alreadyHadPr, open: left } = facts.charts.outcomes;
    const jobs = m + held + parked + skipped + superseded + alreadyHadPr + left;
    placed.push({
      at: startMs + 0.5,
      panel: {
        kind: "plan",
        title: "The plan",
        cast: ["planner", "fixer"],
        speaker: "planner",
        words: say(
          [
            () => `${plural(jobs, "job")} on the list. Tirion takes them one at a time.`,
            () => `The list has ${plural(jobs, "job")}. One at a time, small diffs only.`,
            () => `${plural(jobs, "job")} picked. Small diffs, one at a time.`,
          ],
          "plan",
          undefined,
        ),
      },
    });
  }
  return placed
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => order(a) - order(b) || a.at - b.at || a.index - b.index)
    .slice(0, MAX_PANELS)
    .map(({ panel }) => panel);
}

/** The start first and the end last, whatever their times; the rest by time. */
const order = ({ panel }: Placed): number => (panel.kind === "start" ? 0 : panel.kind === "end" ? 2 : 1);

type Say = <T>(bank: readonly ((value: T) => string)[], kind: string, value: T) => string;

/** Small counts as words, for a sentence that starts with one; larger ones stay digits. */
const NUMBER_WORDS = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve"] as const;
const countWord = (count: number): string => NUMBER_WORDS[count] ?? String(count);

/** The worst moment, if there was one: a restart first, then an outage, then a refusal, then an exit-code streak. */
function worstMoment(
  facts: ReportFacts,
  v: (value: unknown) => string,
  clock: (iso: string | undefined, fallback: string) => string,
  clockMs: (ms: number) => string,
  say: Say,
): Placed | undefined {
  const restart = facts.moments?.restarts[0];
  if (restart !== undefined) {
    const at = Date.parse(restart.resumedAt ?? restart.startedAt);
    const back = clock(restart.resumedAt ?? restart.startedAt, "later");
    const down = clock(restart.stoppedAt, "");
    let words: string;
    if (restart.stoppedAt === undefined || down === "") words = `Started again at ${back}. The log has nothing from before that.`;
    else if (restart.resumedAt === undefined) words = `Lights went out at ${down}. Started again at ${back}, but stopped before picking up.`;
    else {
      const step = v(restart.step);
      const of = v(restart.of);
      words = say(
        [
          () => `Lights went out at ${down}. Picked up at ${back} from step ${step} of ${of}.`,
          () => `${down}: lights out. ${back}: back, from step ${step} of ${of}.`,
          () => `The process went down at ${down}. At ${back} we picked up from step ${step} of ${of}.`,
        ],
        "restart",
        undefined,
      );
    }
    return { at: Number.isNaN(at) ? 0 : at, panel: { kind: "restart", title: "A restart", cast: ["watchdog", "fixer"], speaker: "watchdog", words } };
  }
  const outage = facts.timeline.find(({ kind }) => kind === "outage");
  if (outage !== undefined) {
    const from = clockMs(outage.ms);
    const to = clockMs(outage.endMs ?? outage.ms);
    const minutes = Math.round(((outage.endMs ?? outage.ms) - outage.ms) / 60_000);
    // An outage of SonarQube or GitHub names the service; the model's keeps its own words.
    const who = outage.service ?? "The model";
    const whom = outage.service ?? "the model";
    return {
      at: outage.ms,
      panel: {
        kind: "outage",
        title: "An outage",
        cast: ["fixer", "watchdog"],
        speaker: "fixer",
        words: say(
          [
            () => `${from}. ${who} stopped answering. We wait, we do not guess.`,
            () => `${from} to ${to}: no answer from ${whom}. We wait, we do not guess.`,
            () => `${from}. ${who} went quiet for ${minutes} minutes. We wait, we do not guess.`,
          ],
          "outage",
          undefined,
        ),
      },
    };
  }
  const refusal = facts.moments?.refusals[0];
  if (refusal !== undefined) {
    const t = clock(refusal.time, "Later");
    return {
      at: Date.parse(refusal.time),
      panel: {
        kind: "refusal",
        title: "A refusal",
        cast: ["reviewer", "fixer"],
        speaker: "reviewer",
        ...(refusal.file === undefined ? {} : { note: v(refusal.file) }),
        words: say([() => `${t}. No. Try again.`, () => `${t}. Not this one. Try again.`, () => `${t}. No. Another candidate, please.`], "refusal", undefined),
      },
    };
  }
  const streak = facts.moments?.streaks?.[0];
  if (streak !== undefined && Number.isInteger(streak.count) && streak.count > 0) {
    const t = clock(streak.time, "Later");
    const code = v(streak.code);
    const tries = countWord(streak.count);
    const at = Date.parse(streak.time);
    return {
      at: Number.isNaN(at) ? 0 : at,
      panel: {
        kind: "streak",
        title: "A bad streak",
        cast: ["fixer", "watchdog"],
        speaker: "fixer",
        words: say(
          [
            () => `${t}. ${tries} tries in a row came back with exit code ${code}. We did not guess.`,
            () => `${t}. ${tries} tries, exit code ${code} every time. We do not guess.`,
            () => `${t}. Exit code ${code}, ${streak.count} times in a row. We did not guess.`,
          ],
          "streak",
          undefined,
        ),
      },
    };
  }
  return undefined;
}

/** Breaks words into lines of at most `width` characters; a longer word is cut. At most `most` lines. */
export function wrapWords(text: string, width: number, most: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ").filter((part) => part !== "")) {
    let rest = word;
    while (rest.length > width) {
      if (line !== "") lines.push(line);
      lines.push(rest.slice(0, width));
      rest = rest.slice(width);
      line = "";
    }
    if (line === "") line = rest;
    else if (line.length + 1 + rest.length <= width) line = `${line} ${rest}`;
    else {
      lines.push(line);
      line = rest;
    }
  }
  if (line !== "") lines.push(line);
  if (lines.length <= most) return lines;
  const kept = lines.slice(0, most);
  kept[most - 1] = `${(kept[most - 1] ?? "").slice(0, width - 1)}…`;
  return kept;
}

/** At most `width` characters, the end kept: a file's name matters more than its folders. */
const tail = (text: string, width: number): string => ([...text].length <= width ? text : `…${[...text].slice(-(width - 1)).join("")}`);

const BUBBLE = { left: 10, right: 180, top: 36, line: 16, chars: 21, lines: 8 } as const;
const GROUND = 300;

function drawAgent(agent: ComicAgent, cx: number, light: ComicPanel["light"]): string {
  const { colour, label } = AGENTS[agent];
  const name = `<text class="tag" x="${cx}" y="${GROUND + 18}" font-size="11" font-weight="500" font-family="${FONTS.mono}" text-anchor="middle" fill="${STRIP.tag}">${escapeHtml(label)}</text>`;
  const eyes = (y: number): string =>
    `<circle cx="${cx - 8}" cy="${y}" r="5" fill="${EYE}"/><circle cx="${cx + 8}" cy="${y}" r="5" fill="${EYE}"/><circle cx="${cx - 7}" cy="${y + 1}" r="2.2" fill="${INK}"/><circle cx="${cx + 9}" cy="${y + 1}" r="2.2" fill="${INK}"/>`;
  const smile = (y: number): string => `<path d="M${cx - 7},${y} Q${cx},${y + 6} ${cx + 7},${y}" fill="none" stroke="${INK}" stroke-width="2" stroke-linecap="round"/>`;
  const body = `<rect x="${cx - 22}" y="${GROUND - 64}" width="44" height="64" rx="18" fill="${colour}"/>`;
  switch (agent) {
    case "scout":
      return `<g>${body}${eyes(254)}<rect x="${cx - 17}" y="${246}" width="34" height="8" rx="3" fill="${INK}"/><circle cx="${cx - 9}" cy="252" r="7" fill="${INK}"/><circle cx="${cx + 9}" cy="252" r="7" fill="${INK}"/><circle cx="${cx - 9}" cy="252" r="4" fill="${EYE}"/><circle cx="${cx + 9}" cy="252" r="4" fill="${EYE}"/>${smile(272)}${name}</g>`;
    case "planner":
      return `<g>${body}${eyes(254)}${smile(268)}<rect x="${cx + 10}" y="266" width="20" height="26" rx="2" fill="${BRAND.cream}" stroke="${STRIP.ground}" stroke-width="1.5"/><rect x="${cx + 15}" y="263" width="10" height="5" rx="1" fill="${STRIP.ground}"/><path d="M${cx + 14},274H${cx + 26}M${cx + 14},280H${cx + 26}M${cx + 14},286H${cx + 22}" stroke="${STRIP.ground}" stroke-width="1.5"/>${name}</g>`;
    case "fixer":
      return `<g>${body}${eyes(254)}${smile(268)}<path d="M${cx + 14},290 L${cx + 32},266" stroke="${BRAND.slate}" stroke-width="5" stroke-linecap="round"/><circle cx="${cx + 34}" cy="263" r="6" fill="none" stroke="${BRAND.slate}" stroke-width="4"/>${name}</g>`;
    case "verifier":
      return `<g>${body}${eyes(254)}${smile(268)}<path d="M${cx + 16},292 L${cx + 26},278" stroke="${STRIP.prop}" stroke-width="4" stroke-linecap="round"/><circle cx="${cx + 31}" cy="270" r="9" fill="${BRAND.slate}" stroke="${STRIP.prop}" stroke-width="3"/>${name}</g>`;
    case "reviewer":
      return `<g>${body}${eyes(254)}<circle cx="${cx - 8}" cy="254" r="7" fill="none" stroke="${INK}" stroke-width="2"/><circle cx="${cx + 8}" cy="254" r="7" fill="none" stroke="${INK}" stroke-width="2"/><path d="M${cx - 1},254H${cx + 1}" stroke="${INK}" stroke-width="2"/><path d="M${cx - 6},272H${cx + 6}" stroke="${INK}" stroke-width="2" stroke-linecap="round"/>${name}</g>`;
    case "watchdog":
      return `<g><polygon points="${cx - 20},${GROUND - 58} ${cx - 12},${GROUND - 74} ${cx - 6},${GROUND - 58}" fill="${colour}"/><polygon points="${cx + 20},${GROUND - 58} ${cx + 12},${GROUND - 74} ${cx + 6},${GROUND - 58}" fill="${colour}"/><ellipse cx="${cx}" cy="${GROUND - 30}" rx="24" ry="31" fill="${colour}"/><ellipse cx="${cx}" cy="${GROUND - 18}" rx="14" ry="15" fill="${BRAND.cream}"/><circle cx="${cx - 9}" cy="252" r="8" fill="${EYE}"/><circle cx="${cx + 9}" cy="252" r="8" fill="${EYE}"/><circle cx="${cx - 9}" cy="253" r="3.5" fill="${INK}"/><circle cx="${cx + 9}" cy="253" r="3.5" fill="${INK}"/><polygon points="${cx - 3},262 ${cx + 3},262 ${cx},268" fill="${INK}"/>${name}</g>`;
    case "gate": {
      const lamp = LIGHT[light ?? "amber"];
      return `<g><rect x="${cx - 30}" y="${GROUND - 70}" width="6" height="70" rx="2" fill="${colour}"/><rect x="${cx + 24}" y="${GROUND - 70}" width="6" height="70" rx="2" fill="${colour}"/><rect x="${cx - 24}" y="${GROUND - 46}" width="48" height="6" fill="${colour}"/><rect x="${cx - 24}" y="${GROUND - 26}" width="48" height="6" fill="${colour}"/><rect x="${cx - 14}" y="${GROUND - 92}" width="28" height="24" rx="6" fill="${colour}"/><circle cx="${cx}" cy="${GROUND - 98}" r="7" fill="${lamp}" stroke="${INK}" stroke-width="1.5"/><circle cx="${cx - 5}" cy="${GROUND - 81}" r="2.5" fill="${EYE}"/><circle cx="${cx + 5}" cy="${GROUND - 81}" r="2.5" fill="${EYE}"/>${name}</g>`;
    }
  }
}

/** One panel drawn at the origin, 190 by 340. */
export function drawPanel(panel: ComicPanel): string {
  const lines = wrapWords(panel.words, BUBBLE.chars, BUBBLE.lines);
  const bottom = BUBBLE.top + 14 + lines.length * BUBBLE.line;
  const places = panel.cast.length === 1 ? [95] : [55, 135];
  const speakerAt = places[Math.max(0, panel.cast.indexOf(panel.speaker))] ?? 95;
  const tip = Math.min(Math.max(speakerAt, 30), 160);
  const text = lines
    .map((line, index) => `<text x="${BUBBLE.left + 10}" y="${BUBBLE.top + 20 + index * BUBBLE.line}" font-size="13" fill="${STRIP.text}">${escapeHtml(line)}</text>`)
    .join("");
  const note =
    panel.note === undefined || panel.note === ""
      ? ""
      : `<text class="note" x="95" y="${GROUND + 34}" font-size="10" font-family="${FONTS.mono}" text-anchor="middle" fill="${STRIP.label}">${escapeHtml(tail(panel.note, 32))}</text>`;
  return [
    `<rect x="0" y="0" width="${PANEL.width}" height="${PANEL.height}" rx="16" fill="${STRIP.frame}"/>`,
    `<text class="title" x="12" y="24" font-size="13" font-weight="700" font-family="${FONTS.display}" fill="${STRIP.text}">${escapeHtml(panel.title)}</text>`,
    `<line x1="10" y1="${GROUND}" x2="180" y2="${GROUND}" stroke="${STRIP.ground}" stroke-width="2"/>`,
    `<polygon points="${tip - 10},${bottom - 1} ${tip + 10},${bottom - 1} ${speakerAt},${Math.min(bottom + 22, 226)}" fill="${STRIP.bubble}" stroke="${STRIP.label}" stroke-width="1.5" stroke-linejoin="round"/>`,
    `<rect x="${BUBBLE.left}" y="${BUBBLE.top}" width="${BUBBLE.right - BUBBLE.left}" height="${bottom - BUBBLE.top}" rx="14" fill="${STRIP.bubble}" stroke="${STRIP.label}" stroke-width="1.5"/>`,
    `<rect x="${tip - 9}" y="${bottom - 3}" width="18" height="4" fill="${STRIP.bubble}"/>`,
    text,
    ...panel.cast.map((agent, index) => drawAgent(agent, places[index] ?? 95, panel.light)),
    note,
  ].join("");
}

/** The words of a panel for a screen reader or the text version, unescaped. */
export const panelText = (panel: ComicPanel): string =>
  `${panel.title}. ${AGENTS[panel.speaker].name}: ${panel.words}${panel.note === undefined || panel.note === "" ? "" : ` (${panel.note})`}`;

const COUNT_WORDS: Readonly<Record<number, string>> = { 1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six" };

/** The strip's heading, with the real number of frames: "Last night, in five frames". */
export const framesHeading = (count: number): string => `Last night, in ${COUNT_WORDS[count] ?? String(count)} ${count === 1 ? "frame" : "frames"}`;

const stripLabel = (panels: readonly ComicPanel[]): string => `${framesHeading(panels.length)}: ${panels.map(({ title }) => title.toLowerCase()).join(", ")}.`;

/** The strip as one SVG: the panels in one row, at most 1200 by 360. */
export function buildComic(facts: ReportFacts, options: ComicOptions = {}): string {
  const panels = comicPanels(facts, options);
  const width = panels.length * PANEL.step;
  const label = escapeHtml(stripLabel(panels));
  const drawn = panels.map((panel, index) => `<g transform="translate(${index * PANEL.step + (PANEL.step - PANEL.width) / 2},${PANEL.top})">${drawPanel(panel)}</g>`).join("");
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${PANEL.stripHeight}" width="${width}" height="${PANEL.stripHeight}" role="img" aria-label="${label}" font-family="${FONTS.sans}">`,
    `<title>${label}</title>`,
    `<desc>${panels.map((panel) => escapeHtml(panelText(panel))).join(" ")}</desc>`,
    drawn,
    "</svg>",
    "",
  ].join("\n");
}

/** The strip for a page: its heading with the real frame count, and the storyboard. */
export interface ComicStory {
  readonly heading: string;
  readonly figure: string;
}

/**
 * The strip for a page as a storyboard: each frame its own inline `<svg>`, its title inside the frame, in one row on a
 * wide screen and two or three to a row on a phone, with a text version of the frames below.
 */
export function comicStory(facts: ReportFacts, options: ComicOptions = {}): ComicStory {
  const panels = comicPanels(facts, options);
  const frames = panels.map((panel) => `<li><svg viewBox="0 0 ${PANEL.width} ${PANEL.height}" role="img" aria-label="${escapeHtml(panelText(panel))}">${drawPanel(panel)}</svg></li>`).join("");
  const text = panels.map((panel) => `<li>${escapeHtml(panelText(panel))}</li>`).join("");
  return {
    heading: framesHeading(panels.length),
    figure: `<figure class="strip" aria-label="${escapeHtml(stripLabel(panels))}"><ol class="frames n${panels.length}">${frames}</ol><details><summary>Read the frames</summary><ol>${text}</ol></details></figure>`,
  };
}

/** The storyboard alone, without its heading. */
export const comicFigure = (facts: ReportFacts, options: ComicOptions = {}): string => comicStory(facts, options).figure;
