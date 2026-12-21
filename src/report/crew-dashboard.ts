import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { LinkSettings } from "../domain/links.js";
import { parseLine, type LogLine } from "../runlog/chain.js";
import { listLogFiles, readCompleteLines } from "../runlog/log-files.js";
import type { Mask } from "../runlog/mask.js";
import { verifyLog } from "../runlog/verify.js";
import { writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";
import { comicStory } from "./comic.js";
import { CREW_NAME } from "./crew-name.js";
import { chip, escapeHtml, hero, numbersTable, pageShell, sectionNav, shortId, tableCard, type HeroFigure, type NavItem } from "./html.js";
import { localDate, localDay, localDayKey, localStart, localTime, zoneLabel } from "./local-time.js";
import { reportFacts, reportFiles, type ReportFacts } from "./morning-report.js";
import { operatorNoteOption } from "./operator-notes.js";
import { scoreSuggestions, type RuleScore } from "./night-charts.js";
import { NightPanels } from "./night-panels.js";
import { NOT_RECORDED } from "./night-story.js";
import { HOUR, LABEL, money, n, TONE_CHIP, vbarPath, windowAndWorking } from "./page-parts.js";

/** The dry run's own folder below `runs/` (src/main.ts `foldersFor`), and a kept copy of it such as `dry-run.1`. */
export const DRY_RUN_FOLDER = "dry-run";
export const DRY_RUN_COPY = /^dry-run(\.[A-Za-z0-9_-]{1,40})?$/u;
export const DASHBOARD_FILE = "index.html";
/** The top runs folder, where `index.html` lives: the parent of a dry-run folder, else the folder itself. */
export const dashboardFolderOf = (runsFolder: string): string => (DRY_RUN_COPY.test(basename(runsFolder)) ? dirname(runsFolder) : runsFolder);
export const DASHBOARD_COMMAND = "node dist/src/main.js dashboard";
export const VERIFY_COMMAND = "node dist/src/main.js verify-log";
/** A run shorter than this is a short run, not a night. */
export const SHORT_RUN_MS = 2 * HOUR;

export type RunKind = "night" | "short run" | "dry run";

/** The crew dashboard's groups, in reading order. */
export const CREW_SECTIONS: readonly NavItem[] = [
  { id: "tonight", label: "Tonight" },
  { id: "trends", label: "Trends" },
  { id: "history", label: "History" },
  { id: "rules", label: "Rules" },
  { id: "controls", label: "Controls" },
];

export interface RunEntry {
  readonly runId: string;
  /** The log's folder below `runs/`: "" for `runs/` itself, else the dry-run folder or a copy of it. */
  readonly folder: string;
  readonly kind: RunKind;
  /** False when a file holding one of its lines fails the chain check: it then has no figures. */
  readonly verified: boolean;
  /** The first and last line's UTC times, whatever the check found. */
  readonly first?: string;
  readonly last?: string;
  readonly facts?: ReportFacts;
  /** Reports below `runs/`, only when the file exists. */
  readonly html?: string;
  readonly markdown?: string;
}

export interface CrewTarget {
  readonly runsFolder: string;
  readonly mask: Mask;
  readonly timeZone?: string;
  readonly links?: LinkSettings;
}

const SAFE_RELATIVE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u;
const FILE_OF_PROBLEM = /^(\d{4}-\d{2}-\d{2}\/\d{2}\.jsonl)\b/u;

/** `runs/` itself, then the dry-run folder and its kept copies, in name order. */
function logFolders(runsFolder: string): string[] {
  if (!existsSync(runsFolder)) return [""];
  const copies = readdirSync(runsFolder)
    .filter((name) => DRY_RUN_COPY.test(name) && statSync(safePath(runsFolder, name)).isDirectory())
    .sort((a, b) => a.localeCompare(b, "en"));
  return ["", ...copies];
}

const relative = (folder: string, file: string): string | undefined => {
  const path = folder === "" ? file : `${folder}/${file}`;
  return SAFE_RELATIVE.test(path) && !path.split("/").includes("..") ? path : undefined;
};

/** Every run in one log folder, each checked with the same chain check as `verify-log`. */
function runsIn(runsFolder: string, folder: string, timeZone: string | undefined, links: LinkSettings): RunEntry[] {
  const root = folder === "" ? runsFolder : safePath(runsFolder, folder);
  const check = verifyLog(root);
  const files = listLogFiles(root);
  const badFiles = new Set<string>();
  let wholeFolderBad = false;
  for (const problem of check.problems) {
    const file = FILE_OF_PROBLEM.exec(problem)?.[1];
    if (file !== undefined && files.includes(file)) badFiles.add(file);
    else wholeFolderBad = true;
  }
  const byRun = new Map<string, { lines: LogLine[]; files: Set<string> }>();
  for (const file of files) {
    for (const text of readCompleteLines(root, file)) {
      const line = parseLine(text);
      if (line === undefined) continue;
      const entry = byRun.get(line.run_id) ?? { lines: [], files: new Set<string>() };
      entry.lines.push(line);
      entry.files.add(file);
      byRun.set(line.run_id, entry);
    }
  }
  return [...byRun].map(([runId, { lines, files: held }]) => {
    const verified = !wholeFolderBad && ![...held].some((file) => badFiles.has(file));
    const first = lines[0]?.time;
    const last = lines.at(-1)?.time;
    const span = first === undefined || last === undefined ? 0 : Date.parse(last) - Date.parse(first);
    const kind: RunKind = folder !== "" ? "dry run" : span < SHORT_RUN_MS ? "short run" : "night";
    const names = reportFiles(lines, runId);
    const existing = (file: string): string | undefined => (existsSync(safePath(root, file)) ? relative(folder, file) : undefined);
    const html = existing(names.html);
    const markdown = existing(names.markdown);
    return {
      runId,
      folder,
      kind,
      verified,
      ...(first === undefined ? {} : { first }),
      ...(last === undefined ? {} : { last }),
      ...(verified ? { facts: reportFacts(lines, timeZone, { runId, links, ...operatorNoteOption(root, lines) }) } : {}),
      ...(html === undefined ? {} : { html }),
      ...(markdown === undefined ? {} : { markdown }),
    };
  });
}

/** Every run under `runs/`, dry runs and short runs included, oldest first. Nothing is left out. */
export function crewRuns(runsFolder: string, timeZone?: string, links: LinkSettings = {}): RunEntry[] {
  return logFolders(runsFolder)
    .flatMap((folder) => runsIn(runsFolder, folder, timeZone, links))
    .sort((a, b) => (a.first ?? "").localeCompare(b.first ?? "", "en") || a.runId.localeCompare(b.runId, "en"));
}

export { TONE_CHIP } from "./page-parts.js";

const KIND_ICON: Readonly<Record<RunKind, string>> = { night: "&#x263E;", "short run": "&#x25D1;", "dry run": "&#x25CC;" };
const kindChip = (kind: RunKind): string => `<span class="chip"><span class="icon" aria-hidden="true">${KIND_ICON[kind]}</span>${kind}</span>`;

const sumScores = (scores: readonly RuleScore[]): RuleScore => {
  const [head] = scores;
  const total = (key: "jobs" | "skipped" | "skippedByPolicy" | "attempts" | "passed" | "merged" | "parked" | "refusals" | "gateFails"): number =>
    scores.reduce((sum, score) => sum + score[key], 0);
  const jobs = total("jobs");
  const merged = total("merged");
  return {
    rule: head?.rule ?? "",
    words: head?.words ?? "",
    jobs,
    skipped: total("skipped"),
    skippedByPolicy: total("skippedByPolicy"),
    attempts: total("attempts"),
    passed: total("passed"),
    merged,
    parked: total("parked"),
    refusals: total("refusals"),
    gateFails: total("gateFails"),
    ...(jobs >= 1 ? { successRate: merged / jobs } : {}),
  };
};

interface TrendPoint {
  readonly label: string;
  readonly title: string;
  readonly value: number | undefined;
  readonly shown: string;
}

/** A trend chart's drawing, in SVG units: at a 300 px card the plot between top and bottom is 150 px tall. */
/**
 * The trend plot area. `inset` keeps the first bar or point clear of the plot's left edge, where the min and max labels
 * end, so no label overlaps a mark: the widest bar is 32 units, half of it left of its point.
 */
export const TREND = { width: 480, top: 24, bottom: 264, left: 80, right: 480 - 64, inset: 28, rangeGap: 8 } as const;
const TW = TREND.width;
const TH = TREND.bottom + 84;
const T_LEFT = TREND.left;
const T_RIGHT = TREND.right;
const T_TOP = TREND.top;
const T_BOTTOM = TREND.bottom;

class CrewPage extends NightPanels {
  constructor(
    private readonly runs: readonly RunEntry[],
    private readonly latest: RunEntry | undefined,
    options: ConstructorParameters<typeof NightPanels>[1],
  ) {
    super(latest?.facts ?? reportFacts([], options.timeZone, { runId: "none" }), options);
  }

  /** Runs with figures that count: checked, and not a dry run. */
  private counted(): RunEntry[] {
    return this.runs.filter(({ verified, kind, facts }) => verified && kind !== "dry run" && facts !== undefined);
  }

  /** The hero band: the latest night, its headline and status chip, and four figures across every night. */
  private header(): string {
    const latest = this.latest;
    const sub =
      latest === undefined
        ? "No run has a log that verifies yet."
        : `Latest night: ${this.v(latest.first === undefined ? NOT_RECORDED : localDate(latest.first, this.options.timeZone))}, run <code>${this.v(latest.runId)}</code>`;
    const facts = latest?.facts;
    const totals = this.totals();
    // As on the night page: the short title in the display size, the full sentence under it as the lead.
    const short = facts?.title;
    const headline = facts === undefined ? "" : this.v(short ?? facts.headline);
    const lead = facts === undefined || short === undefined ? {} : { lead: this.v(facts.headline) };
    return hero({
      title: CREW_NAME,
      sub,
      headline,
      ...lead,
      status: facts === undefined ? "" : chip(TONE_CHIP[facts.tone].level, TONE_CHIP[facts.tone].word),
      figures: [totals.nights, totals.merged, totals.removed, totals.success],
    });
  }

  /** The latest night's strip, inline: the page's CSP allows images only as data. */
  private story(): string {
    const facts = this.latest?.facts;
    if (facts === undefined) return "";
    const { timeZone, mask } = this.options;
    const { heading, figure } = comicStory(facts, { ...(timeZone === undefined ? {} : { timeZone }), mask });
    return this.section(heading, figure);
  }

  private flagsNow(): string {
    if (this.latest?.facts === undefined) return this.section("Flags now", `<p class="muted">No night to read flags from.</p>`);
    return this.decide("Flags now");
  }

  private tile({ label, value, note }: HeroFigure): string {
    return `<div class="tile"><div class="label">${label}</div><div class="value">${value}</div>${note === undefined || note === "" ? "" : `<div class="note">${note}</div>`}</div>`;
  }

  /** The figures across every counted night, each with its label and note, for the hero and the tiles. */
  private totals(): Readonly<Record<"nights" | "merged" | "removed" | "success" | "cost" | "critical", HeroFigure>> {
    const counted = this.counted();
    const facts = counted.map(({ facts }) => facts as ReportFacts);
    const nights = this.runs.filter(({ kind }) => kind === "night").length;
    const others = this.runs.length - nights;
    const merged = facts.reduce((sum, { charts }) => sum + charts.outcomes.merged, 0);
    const scores = facts.flatMap(({ charts }) => charts.ruleScores);
    const tried = scores.reduce((sum, { jobs: count }) => sum + count, 0);
    const triedMerged = scores.reduce((sum, { merged: count }) => sum + count, 0);
    const skipped = scores.reduce((sum, { skipped: count }) => sum + count, 0);
    const both = facts.filter(({ openBefore, openAfter }) => openBefore !== undefined && openAfter !== undefined);
    const removed = both.reduce((sum, { openBefore, openAfter }) => sum + ((openBefore ?? 0) - (openAfter ?? 0)), 0);
    const usd = facts.reduce((sum, { spend }) => sum + spend.usdMicros, 0);
    const withUsd = facts.reduce((sum, { spend }) => sum + spend.runsWithUsd, 0);
    const allRuns = facts.reduce((sum, { spend }) => sum + spend.runs, 0);
    const critical = facts.reduce((sum, { critical: count }) => sum + count, 0);
    const notRecorded = `<span class="muted">${NOT_RECORDED}</span>`;
    return {
      nights: { label: "Nights run", value: String(nights), note: others === 0 ? "" : `and ${others} dry or short ${others === 1 ? "run" : "runs"}` },
      merged: { label: "Fixes merged", value: String(merged), note: "dry runs left out" },
      removed: {
        label: "Issues removed",
        value: both.length === 0 ? notRecorded : String(removed),
        note: both.length === 0 ? "no night with both counts" : `from ${both.length} ${both.length === 1 ? "night" : "nights"} with both counts`,
      },
      success: {
        label: "Merge success",
        value: tried === 0 ? notRecorded : `${Math.round((triedMerged / tried) * 100)}%`,
        note: tried === 0 ? `no job tried; ${skipped} skipped` : `${triedMerged} of ${tried} jobs tried; ${skipped} skipped`,
      },
      cost: {
        label: "Cost per merged fix",
        value: withUsd === 0 || merged === 0 ? notRecorded : money(usd / merged),
        note: withUsd === 0 ? "no run reported a cost" : merged === 0 ? "no fix merged" : `API prices, ${withUsd} of ${allRuns} runs counted`,
      },
      critical: { label: "Critical lines", value: String(critical), note: critical === 0 ? "none" : "see each night's page" },
    };
  }

  /** Only the figures the hero does not show: nights, merged, removed and success are in the hero band. */
  private glance(): string {
    const { cost, critical } = this.totals();
    return this.section("At a glance", `<div class="tiles">${[cost, critical].map((figure) => this.tile(figure)).join("")}</div>`);
  }

  /** One measure per chart: a line or bars, a label under every night, the value on the last point only. */
  private trend(title: string, points: readonly TrendPoint[], kind: "line" | "bars", fill: string): string {
    const known = points.map(({ value }) => value).filter((value): value is number => value !== undefined);
    const top = Math.max(1, ...known) * 1.15;
    const first = T_LEFT + TREND.inset;
    const step = points.length <= 1 ? 0 : (T_RIGHT - first) / (points.length - 1);
    const x = (index: number): number => (points.length <= 1 ? (first + T_RIGHT) / 2 : first + index * step);
    const y = (value: number): number => T_BOTTOM - (value / top) * (T_BOTTOM - T_TOP);
    const parts: string[] = [
      `<line x1="${T_LEFT}" y1="${T_BOTTOM}" x2="${T_RIGHT}" y2="${T_BOTTOM}" stroke="var(--line)"/>`,
      `<line x1="${T_LEFT}" y1="${n(y(top / 1.15))}" x2="${T_RIGHT}" y2="${n(y(top / 1.15))}" stroke="var(--grid)"/>`,
    ];
    // A label such as "18 Dec 19:30" is about 100 units wide: closer than that, the labels tilt.
    const tilt = points.length > 1 && step < 110;
    points.forEach(({ label }, index) => {
      const at = n(x(index));
      parts.push(
        tilt
          ? `<text class="axis" x="${at}" y="${T_BOTTOM + 18}" font-size="13" text-anchor="end" transform="rotate(-35 ${at} ${T_BOTTOM + 18})">${this.v(label)}</text>`
          : `<text class="axis" x="${at}" y="${T_BOTTOM + 24}" font-size="${LABEL - 2}" text-anchor="middle">${this.v(label)}</text>`,
      );
    });
    // The y range as small text left of the plot area, outside every mark: the highest and the lowest value, at their heights.
    const withValue = points.filter((point): point is TrendPoint & { value: number } => point.value !== undefined);
    const high = withValue.reduce<(typeof withValue)[number] | undefined>((best, point) => (best === undefined || point.value > best.value ? point : best), undefined);
    const low = withValue.reduce<(typeof withValue)[number] | undefined>((best, point) => (best === undefined || point.value < best.value ? point : best), undefined);
    const rangeText = (word: string, point: TrendPoint & { value: number }, dy: number): string =>
      `<text class="axis range" x="${T_LEFT - TREND.rangeGap}" y="${n(y(point.value) + dy)}" font-size="13" text-anchor="end">${word} ${this.v(point.shown)}</text>`;
    if (high !== undefined && low !== undefined) {
      if (high.value === low.value) parts.push(rangeText("all", high, 4));
      else {
        // Two values close together are pulled apart so both stay readable.
        const gap = y(low.value) - y(high.value);
        const spread = gap >= 16 ? 0 : (16 - gap) / 2;
        parts.push(rangeText("max", high, 4 - spread), rangeText("min", low, 4 + spread));
      }
    }
    if (kind === "line") {
      let path = "";
      points.forEach(({ value }, index) => {
        if (value === undefined) return;
        path += `${path === "" || points[index - 1]?.value === undefined ? "M" : "L"}${n(x(index))},${n(y(value))}`;
      });
      if (path !== "") parts.push(`<path d="${path}" fill="none" stroke="${fill}" stroke-width="2" stroke-linejoin="round"/>`);
      points.forEach(({ value, title: hover }, index) => {
        if (value !== undefined) parts.push(`<circle cx="${n(x(index))}" cy="${n(y(value))}" r="4.5" fill="${fill}"><title>${this.v(hover)}</title></circle>`);
      });
    } else {
      const width = Math.min(32, Math.max(6, (points.length <= 1 ? 64 : step) * 0.6));
      points.forEach(({ value, title: hover }, index) => {
        if (value === undefined) return;
        const height = Math.max(value === 0 ? 0 : 2, T_BOTTOM - y(value));
        parts.push(`<path d="${vbarPath(x(index) - width / 2, T_BOTTOM - height, width, height)}" fill="${fill}"><title>${this.v(hover)}</title></path>`);
      });
    }
    const lastIndex = points.findLastIndex(({ value }) => value !== undefined);
    const last = points[lastIndex];
    if (last?.value !== undefined) parts.push(`<text x="${n(x(lastIndex) + 8)}" y="${n(y(last.value) - 8)}" font-size="${LABEL - 2}" font-weight="600">${this.v(last.shown)}</text>`);
    const svg = `<svg viewBox="0 0 ${TW} ${TH}" role="img" aria-label="${title}, one value per night">${parts.join("")}</svg>`;
    const rows = points.map(({ label, value, shown }) => [this.v(label), value === undefined ? NOT_RECORDED : this.v(shown)]);
    return `<div class="card"><h3>${title}</h3>${svg}${numbersTable(["Night", title], rows, new Set([1]))}</div>`;
  }

  private trends(): string {
    const nights = this.counted();
    if (nights.length === 0) return this.group("trends", "Trends", [`<p class="lead">No night with a log that verifies yet.</p>`]);
    // The local start of each night; two nights that would read the same add their short run ids.
    const start = (run: RunEntry): string => (run.first === undefined ? NOT_RECORDED : localStart(run.first, this.options.timeZone));
    const seen = new Map<string, number>();
    for (const run of nights) seen.set(start(run), (seen.get(start(run)) ?? 0) + 1);
    const labels = new Map(nights.map((run) => [run, (seen.get(start(run)) ?? 0) > 1 ? `${start(run)} ${shortId(run.runId)}` : start(run)]));
    const label = (run: RunEntry): string => labels.get(run) ?? NOT_RECORDED;
    const point = (run: RunEntry, value: number | undefined, shown: (value: number) => string, words: string): TrendPoint => ({
      label: label(run),
      value,
      shown: value === undefined ? NOT_RECORDED : shown(value),
      title: `${label(run)} (${run.runId}): ${value === undefined ? NOT_RECORDED : `${shown(value)} ${words}`}`,
    });
    const facts = (run: RunEntry): ReportFacts => run.facts as ReportFacts;
    const cost = (run: RunEntry): number | undefined => {
      const { usdMicros, runsWithUsd } = facts(run).spend;
      const merged = facts(run).charts.outcomes.merged;
      return runsWithUsd === 0 || merged === 0 ? undefined : usdMicros / merged;
    };
    return this.group("trends", "Trends", [
      `<p class="lead">One value per night, oldest on the left, the latest labelled. Dry runs are left out.</p>`,
      `<div class="cards trends">${[
        this.trend("SonarQube open at the start", nights.map((run) => point(run, facts(run).openBefore, String, "open")), "line", "var(--c1)"),
        this.trend("Merged", nights.map((run) => point(run, facts(run).charts.outcomes.merged, String, "merged")), "bars", "var(--c3)"),
        this.trend("Parked", nights.map((run) => point(run, facts(run).charts.outcomes.parked, String, "parked")), "bars", "var(--c2)"),
        this.trend("Cost per merged fix", nights.map((run) => point(run, cost(run), money, "per merged fix")), "line", "var(--c4)"),
      ].join("")}</div>`,
    ]);
  }

  /** A link to a report below `runs/`, relative, only for a checked path. */
  private reportLink(path: string | undefined, word: string, runId: string): string {
    if (path === undefined || !SAFE_RELATIVE.test(path)) return "";
    return `<a href="${escapeHtml(path)}" rel="noopener noreferrer" title="${word} of run ${this.v(runId)}">${word}</a>`;
  }

  /** One tile of the history strip: when, the kind, the status chip, merged and parked, and the night page when there is one. */
  private runTile(run: RunEntry): string {
    const zone = this.options.timeZone;
    const when = run.first === undefined ? NOT_RECORDED : `${localStart(run.first, zone)} ${zoneLabel(run.first, zone)}`;
    const page = this.reportLink(run.html, "night page", run.runId);
    const link = page === "" ? "" : `<div>${page}</div>`;
    if (!run.verified || run.facts === undefined) {
      return `<li><div class="run critical"><div class="when">${this.v(when)}</div><div class="chips">${kindChip(run.kind)}${chip("critical", "log does not verify")}</div><div class="counts">no figures</div>${link}</div></li>`;
    }
    const tone = TONE_CHIP[run.facts.tone];
    const { merged, parked, alreadyHadPr } = run.facts.charts.outcomes;
    const already = alreadyHadPr === 0 ? "" : `, ${alreadyHadPr} already had a pull request`;
    return `<li><div class="run ${tone.level}"><div class="when">${this.v(when)}</div><div class="chips">${kindChip(run.kind)}${chip(tone.level, tone.word)}</div><div class="counts">${merged} merged, ${parked} parked${already}</div>${link}</div></li>`;
  }

  private runRow(run: RunEntry): string {
    const when = run.first === undefined ? NOT_RECORDED : localTime(run.first, this.options.timeZone);
    const reports = [this.reportLink(run.html, "night page", run.runId), this.reportLink(run.markdown, "Markdown", run.runId)].filter((link) => link !== "");
    const reportCell = reports.length === 0 ? `<span class="muted">no report yet</span>` : reports.join(" ");
    const head = [`<td>${this.v(when)}</td>`, `<td>${this.runIdCode(run.runId)}</td>`, `<td>${kindChip(run.kind)}</td>`];
    if (!run.verified || run.facts === undefined) {
      return `<tr>${head.join("")}<td>${chip("critical", "log does not verify")}</td><td colspan="8" class="muted">no figures: the hash chain of this log does not verify</td><td>${reportCell}</td></tr>`;
    }
    const { charts, held, critical, openBefore, openAfter, window, spend } = run.facts;
    const tone = TONE_CHIP[run.facts.tone];
    const count = (value: number | undefined): string => (value === undefined ? `<span class="muted">${NOT_RECORDED}</span>` : String(value));
    const span = window === undefined ? undefined : Date.parse(window.end) - Date.parse(window.start);
    const cells = [
      chip(tone.level, tone.word),
      String(charts.outcomes.merged),
      String(held),
      String(charts.outcomes.parked),
      String(critical),
      count(openBefore),
      count(openAfter),
      span === undefined && run.facts.workedMs === undefined ? count(undefined) : windowAndWorking(span, run.facts.workedMs),
      spend.runsWithUsd === 0 ? count(undefined) : money(spend.usdMicros),
    ];
    return `<tr>${head.join("")}${cells.map((cell, index) => `<td${index === 0 ? "" : ' class="num"'}>${cell}</td>`).join("")}<td>${reportCell}</td></tr>`;
  }

  /**
   * Every run under one heading per local day of its start, in the report's time zone, newest day first and the newest
   * run first inside a day, with the day's summary line.
   */
  private history(): string {
    if (this.runs.length === 0) return this.group("history", "History", [this.glance(), this.section("History by day", `<p class="muted">No run log under runs/ yet.</p>`)]);
    const zone = this.options.timeZone;
    const byDay = new Map<string, RunEntry[]>();
    for (const run of this.runs) {
      const day = run.first === undefined ? "" : localDayKey(run.first, zone);
      byDay.set(day, [...(byDay.get(day) ?? []), run]);
    }
    const newest = (a: RunEntry, b: RunEntry): number => (b.first ?? "").localeCompare(a.first ?? "", "en") || b.runId.localeCompare(a.runId, "en");
    // Newest day first; runs with no time in their log come last.
    const days = [...byDay]
      .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : b.localeCompare(a, "en")))
      .map(([day, runs]) => [day, [...runs].sort(newest)] as const);
    const names = ["Started", "Run", "Kind", "Status", "Merged", "Held", "Parked", "Critical", "Open before", "Open after", "Window and working", "Cost", "Reports"];
    const numeric = new Set([4, 5, 6, 7, 8, 9, 10, 11]);
    const head = names.map((name, index) => `<th scope="col"${numeric.has(index) ? ' class="num"' : ""}>${name}</th>`).join("");
    const blocks = days.map(([, runs], index) => {
      const first = runs.find(({ first: time }) => time !== undefined)?.first;
      const title = first === undefined ? `Start ${NOT_RECORDED}` : `${localDay(first, zone)}, ${zoneLabel(first, zone)}`;
      const withFacts = runs.flatMap(({ facts }) => (facts === undefined ? [] : [facts]));
      const sum = (pick: (facts: ReportFacts) => number): number => withFacts.reduce((total, facts) => total + pick(facts), 0);
      const unchecked = runs.length - withFacts.length;
      const summary = [
        `${runs.length} ${runs.length === 1 ? "run" : "runs"}`,
        `${sum(({ charts }) => charts.outcomes.merged)} merged`,
        `${sum(({ charts }) => charts.outcomes.parked)} parked`,
        ...(sum(({ charts }) => charts.outcomes.alreadyHadPr) === 0 ? [] : [`${sum(({ charts }) => charts.outcomes.alreadyHadPr)} already had a pull request`]),
        `${sum(({ critical }) => critical)} critical`,
        ...(unchecked === 0 ? [] : [`${unchecked} without figures`]),
      ].join(", ");
      const table = `<table><thead><tr>${head}</tr></thead><tbody>${runs.map((run) => this.runRow(run)).join("")}</tbody></table>`;
      return `<details class="day"${index === 0 ? " open" : ""}><summary><h4>${this.v(title)}</h4><span class="muted small">${summary}</span></summary>${tableCard(table, 960)}</details>`;
    });
    const tiles = days.flatMap(([, runs]) => runs.map((run) => this.runTile(run))).join("");
    return this.group("history", "History", [
      this.glance(),
      this.section("Every run, newest first", `<ol class="runs">${tiles}</ol>`),
      this.section("History by day", `<p class="caption">The newest day is open; open any other day for its runs.</p>${blocks.join("")}`),
    ]);
  }

  /** The scorecard summed over the nights, beside the mode the rule table gives the rule now. */
  private rules(): string {
    const nights = this.counted();
    const byRule = new Map<string, { scores: RuleScore[]; modes: Set<string>; advice: Set<string> }>();
    for (const run of nights) {
      const { charts } = run.facts as ReportFacts;
      for (const score of charts.ruleScores) {
        const entry = byRule.get(score.rule) ?? { scores: [], modes: new Set<string>(), advice: new Set<string>() };
        entry.scores.push(score);
        for (const { rule, mode } of charts.switches.rules) if (rule === score.rule) entry.modes.add(mode);
        for (const { rule, kind, advice } of charts.suggestions) if (rule === score.rule && kind === "pr_only") entry.advice.add(advice);
        byRule.set(score.rule, entry);
      }
    }
    if (byRule.size === 0) return this.group("rules", "Rules", [this.section("Rules across all nights", `<p class="muted">No rule was worked on.</p>`)]);
    const rows = [...byRule]
      .map(([, { scores, modes, advice }]) => ({ score: sumScores(scores), nights: scores.length, modes: [...modes].sort((a, b) => a.localeCompare(b, "en")), advice: [...advice] }))
      .sort((a, b) => b.score.jobs - a.score.jobs || a.score.rule.localeCompare(b.score.rule, "en"))
      .map(({ score, nights: count, modes, advice }) => {
        const found = scoreSuggestions(score, "across all nights");
        const words = [...advice, ...found.map(({ advice: text }) => text)];
        const stricter = advice.length > 0 || found.some(({ kind }) => kind === "person_reads");
        const keep = found.some(({ kind }) => kind === "keep");
        const differ = (stricter && modes.includes("automerge")) || (keep && !modes.includes("automerge"));
        const modeCell = modes.length === 0 ? `<span class="muted">${NOT_RECORDED}</span>` : modes.map((mode) => this.v(mode)).join(", ");
        const cells = [
          `${this.v(score.words)}${score.words === score.rule ? "" : ` <span class="muted small">${this.v(score.rule)}</span>`}`,
          String(count),
          String(score.jobs),
          String(score.skipped),
          String(score.merged),
          String(score.parked),
          String(score.refusals),
          String(score.gateFails),
          this.success(score),
          modeCell,
          `${words.length === 0 ? `<span class="muted">none</span>` : words.map((text) => this.v(text)).join("; ")}${differ ? ` ${chip("warning", "table and evidence differ")}` : ""}`,
        ];
        return `<tr>${cells.map((cell, index) => `<td${index >= 1 && index <= 7 ? ' class="num"' : ""}>${cell}</td>`).join("")}</tr>`;
      });
    const names = ["Rule", "Nights", "Jobs", "Skipped", "Merged", "Parked", "Refusals", "Gate fails", "Success", "Mode now", "Suggestion"];
    const head = names.map((name, index) => `<th scope="col"${index >= 1 && index <= 7 ? ' class="num"' : ""}>${name}</th>`).join("");
    return this.group("rules", "Rules", [
      this.section(
        "Rules across all nights",
        `${tableCard(`<table><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table>`, 960)}<p class="caption">Jobs counts the jobs with at least one Fixer attempt; Success is merged over those. Skipped holds the rest, never a failure. The mode is the rule table's now. A suggestion is never applied: the table in src/config/autonomy.ts decides.</p>`,
      ),
    ]);
  }

  build(): string {
    const latestSwitches = this.latest?.facts === undefined ? `<p class="lead">No night has read the switches yet.</p>` : this.switches("folded");
    const body = [
      this.group("tonight", "Tonight", [this.flagsNow(), this.story()]),
      this.trends(),
      this.history(),
      this.rules(),
      this.group("controls", "Controls", [latestSwitches]),
      `<footer><p>Built from the run logs only. Rebuild with <code>${DASHBOARD_COMMAND}</code>; check the logs with <code>${VERIFY_COMMAND}</code>.</p></footer>`,
    ].join("\n");
    return pageShell(CREW_NAME, body, `${this.header()}${sectionNav(CREW_SECTIONS)}`, CREW_SECTIONS);
  }
}

/** The crew dashboard of every run under `runs/`, as one page. */
export function buildCrewDashboard(runs: readonly RunEntry[], target: Omit<CrewTarget, "runsFolder">): string {
  const latest = runs.findLast(({ kind, facts }) => kind === "night" && facts !== undefined) ?? runs.findLast(({ facts }) => facts !== undefined);
  return new CrewPage(runs, latest, { timeZone: target.timeZone, links: target.links ?? {}, mask: target.mask, markdownFile: latest?.markdown ?? "" }).build();
}

/**
 * Writes `runs/index.html`, atomic, from the run logs only. It is derived: no hash chain or manifest holds it, and
 * `verify-log` reads only the hour files below the date folders.
 */
export function writeCrewDashboard(target: CrewTarget): { readonly file: string; readonly runs: number } {
  const runs = crewRuns(target.runsFolder, target.timeZone, target.links ?? {});
  writeFileAtomic(safePath(target.runsFolder, DASHBOARD_FILE), target.mask(buildCrewDashboard(runs, target)));
  return { file: DASHBOARD_FILE, runs: runs.length };
}
