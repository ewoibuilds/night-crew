import { isAllowedLink, type LinkSettings } from "../domain/links.js";
import type { Mask } from "../runlog/mask.js";
import { chip, escapeHtml, pageShell, type Level } from "./html.js";
import { localDate, localTime } from "./local-time.js";
import type { ReportFacts, ReportList } from "./morning-report.js";
import { NOT_RECORDED, type ReportLink, type TimelinePoint } from "./night-story.js";

export { DASHBOARD_CSP, escapeHtml } from "./html.js";

const VERIFY = "node dist/src/main.js verify-log";
const HOUR = 3_600_000;

export interface DashboardOptions {
  readonly timeZone: string | undefined;
  readonly links: LinkSettings;
  readonly mask: Mask;
  /** The Markdown report beside it, below `runs/`. */
  readonly markdownFile: string;
  /** The hash of the newest log line when the page was written. */
  readonly lastHash?: string;
}

/** The strip's drawing width in SVG units. At its 720 px minimum, a 16-unit label is 12 px. */
const W = 960;
const LEFT = 16;
const RIGHT = W - 16;
const LABEL = 16;
/** About how wide one character of a label is, in SVG units. */
const CHAR = LABEL * 0.56;

const money = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
const hours = (ms: number): string => `${(ms / HOUR).toFixed(1)} h`;

/** The part of the night page every chart shares: values masked then escaped, links checked. */
export class PageParts {
  constructor(
    protected readonly facts: ReportFacts,
    protected readonly options: DashboardOptions,
  ) {}

  /** A value from the log or the settings: masked, then escaped. */
  v(value: unknown): string {
    return escapeHtml(this.options.mask(String(value ?? "")));
  }

  /** A link only to the allowed hosts; otherwise nothing. The title, when given, is shown on hover. */
  link({ url, label }: ReportLink, title?: string): string {
    if (!isAllowedLink(url, this.options.links) || this.options.mask(url) !== url) return "";
    const hover = title === undefined ? "" : ` title="${this.v(title)}"`;
    return `<a href="${escapeHtml(url)}" rel="noopener noreferrer"${hover}>${this.v(label)}</a>`;
  }

  protected notRecorded(): string {
    return `<span class="muted">${NOT_RECORDED}</span>`;
  }

  protected linkOr(link: ReportLink | undefined, title?: string): string {
    const shown = link === undefined ? "" : this.link(link, title);
    return shown === "" ? this.notRecorded() : shown;
  }

  protected list({ items }: ReportList): string {
    const lines = items.map(({ text, links }) => {
      const shown = (links ?? []).map((link) => this.link(link)).filter((html) => html !== "");
      return `<li>${this.v(text)}${shown.length === 0 ? "" : ` (${shown.join(", ")})`}</li>`;
    });
    return `<ul>${lines.join("")}</ul>`;
  }

  protected plainList(lines: readonly string[]): string {
    return `<ul>${lines.map((line) => `<li>${this.v(line)}</li>`).join("")}</ul>`;
  }

  protected time(utc: string | undefined): string {
    return utc === undefined ? NOT_RECORDED : localTime(utc, this.options.timeZone);
  }

  /** A local time of day without the zone. */
  protected clock(ms: number): string {
    return localTime(new Date(ms).toISOString(), this.options.timeZone).split(" ", 1)[0] ?? "";
  }

  protected section(title: string, body: string, status = ""): string {
    return `<section><h2>${title}${status}</h2>${body}</section>`;
  }
}

class Page extends PageParts {
  private header(): string {
    const { window, runId } = this.facts;
    if (window === undefined) {
      return `<header><h1>Night Crew, a night with no times in its log</h1><p class="sub">Run <code>${this.v(runId)}</code></p><p class="headline">${this.v(this.facts.headline)}</p></header>`;
    }
    const zone = localTime(window.start, this.options.timeZone).split(" ").slice(1).join(" ");
    const span = `${this.v(this.time(window.start))} to ${this.v(this.time(window.end))}`;
    return [
      `<header><h1>Night Crew, night of ${this.v(localDate(window.start, this.options.timeZone))}</h1>`,
      `<p class="sub">Run <code>${this.v(runId)}</code>, ${span}, times in ${this.v(zone)}</p>`,
      `<p class="headline">${this.v(this.facts.headline)}</p></header>`,
    ].join("");
  }

  private tile(label: string, value: string, note = ""): string {
    return `<div class="tile"><div class="label">${label}</div><div class="value">${value}</div>${note === "" ? "" : `<div class="note">${note}</div>`}</div>`;
  }

  /** The cost tiles: a short figure, and over how many runs it is in the note. */
  private costTiles(): string[] {
    const { usdMicros, runs, runsWithUsd, merged } = this.facts.spend;
    const counted = runsWithUsd === runs ? `all ${runs} runs counted` : `${runsWithUsd} of ${runs} runs counted`;
    if (runsWithUsd === 0) {
      return [this.tile("Cost", this.notRecorded(), "no run reported a cost"), this.tile("Cost per merged fix", this.notRecorded(), merged === 0 ? "no fix merged" : "no run reported a cost")];
    }
    return [
      this.tile("Cost", money(usdMicros), `API prices, ${counted}`),
      merged === 0 ? this.tile("Cost per merged fix", "none", "no fix merged") : this.tile("Cost per merged fix", money(usdMicros / merged), `API prices, ${counted}`),
    ];
  }

  private tiles(): string {
    const { openBefore, openAfter, workedMs, window, held, parked, critical, changes } = this.facts;
    const count = (value: number | undefined): string => (value === undefined ? this.notRecorded() : String(value));
    const merged = new Set(changes.map(({ prText }) => prText)).size;
    const span = window === undefined ? undefined : Date.parse(window.end) - Date.parse(window.start);
    const removed = openBefore !== undefined && openAfter !== undefined ? openBefore - openAfter : undefined;
    return this.section(
      "At a glance",
      `<div class="tiles">${[
        this.tile("SonarQube open before", count(openBefore)),
        this.tile("SonarQube open after", count(openAfter), removed === undefined ? "" : removed >= 0 ? `${removed} fewer` : `${-removed} more`),
        this.tile("Merged", String(merged), merged === 1 ? "pull request" : "pull requests"),
        this.tile("Held for a person", String(held), held > 0 ? "waits for a decision" : ""),
        this.tile("Parked", String(parked)),
        this.tile("Critical", String(critical), critical > 0 ? "see Needs you" : "none"),
        this.tile("Time on jobs", workedMs === undefined ? this.notRecorded() : hours(workedMs), span === undefined ? "" : `of an ${hours(span)} window`),
        ...this.costTiles(),
      ].join("")}</div>`,
    );
  }

  private timeline(): string {
    const { window, timeline } = this.facts;
    if (window === undefined || timeline.length === 0) return this.section("The night", `<p class="muted">The log holds no times to draw.</p>`);
    const start = Date.parse(window.start);
    const end = Math.max(Date.parse(window.end), start + 1);
    const x = (ms: number): number => Math.round(LEFT + ((Math.min(Math.max(ms, start), end) - start) / (end - start)) * (RIGHT - LEFT));
    const marks = timeline.map((point) => this.mark(point, x)).join("");
    const labels = this.prLabels(timeline, x);
    const svg = `<svg class="wide" viewBox="0 0 ${W} 210" role="img" aria-label="The night from ${this.v(this.time(window.start))} to ${this.v(this.time(window.end))}">${this.axis(start, end, x)}${marks}${labels}</svg>`;
    const rows = timeline
      .map(({ ms, endMs, label, kind }) => `<li>${this.clock(ms)}${endMs === undefined ? "" : ` to ${this.clock(endMs)}`}: ${KIND_WORDS[kind]}, ${this.v(label)}</li>`)
      .join("");
    return this.section(
      "The night",
      `<div class="card"><div class="scroll">${svg}</div><ul class="legend">${LEGEND}</ul></div><details><summary>The night as a list</summary><ol>${rows}</ol></details>`,
    );
  }

  /** Hour ticks in local time, a light grid, and the axis. */
  private axis(start: number, end: number, x: (ms: number) => number): string {
    const every = end - start > 12 * HOUR ? 2 * HOUR : HOUR;
    const ticks: string[] = [];
    for (let at = Math.ceil(start / every) * every; at <= end; at += every) {
      ticks.push(`<line x1="${x(at)}" y1="40" x2="${x(at)}" y2="176" stroke="var(--grid)"/><text class="axis" x="${x(at)}" y="198" font-size="${LABEL}" text-anchor="middle">${this.clock(at)}</text>`);
    }
    return `${ticks.join("")}<line x1="${LEFT}" y1="176" x2="${RIGHT}" y2="176" stroke="var(--line)"/>`;
  }

  /** PR labels above their merges; a label closer to the last shown one than their widths is left out, its title stays. */
  private prLabels(timeline: readonly TimelinePoint[], x: (ms: number) => number): string {
    let lastEnd = Number.NEGATIVE_INFINITY;
    return timeline
      .filter(({ kind }) => kind === "merge")
      .flatMap(({ ms, label }) => {
        const at = x(ms);
        const half = (label.length * CHAR) / 2;
        if (at - half < lastEnd + 8) return [];
        lastEnd = at + half;
        return [`<text x="${at}" y="62" font-size="${LABEL}" text-anchor="middle" aria-hidden="true">${this.v(label)}</text>`];
      })
      .join("");
  }

  private mark({ ms, endMs, kind, label }: TimelinePoint, x: (ms: number) => number): string {
    const title = `<title>${this.v(this.clock(ms))} ${KIND_WORDS[kind]}: ${this.v(label)}</title>`;
    const at = x(ms);
    const width = Math.max(3, x(endMs ?? ms) - at);
    switch (kind) {
      case "wait":
        return `<rect x="${at}" y="70" width="${width}" height="22" rx="3" fill="var(--c0)" opacity=".35">${title}</rect>`;
      case "outage":
        return `<rect x="${at}" y="40" width="${width}" height="136" fill="var(--critical)" opacity=".12">${title}</rect>`;
      case "merge":
        return `<circle cx="${at}" cy="81" r="7" fill="var(--c3)">${title}</circle>`;
      case "park":
        return `<polygon points="${at},106 ${at + 7},114 ${at},122 ${at - 7},114" fill="var(--c2)">${title}</polygon>`;
      case "critical":
        return `<rect x="${at - 6}" y="134" width="12" height="12" rx="2" fill="var(--critical)">${title}</rect>`;
      case "restart":
        return `<line x1="${at}" y1="40" x2="${at}" y2="176" stroke="var(--fg)" stroke-width="2">${title}</line>`;
      case "start":
      case "stop":
        return `<g>${title}<line x1="${at}" y1="40" x2="${at}" y2="176" stroke="var(--muted)" stroke-dasharray="4 4"/><text x="${at}" y="28" font-size="${LABEL}" text-anchor="${kind === "start" ? "start" : "end"}">${kind}</text></g>`;
    }
  }

  private wrong(): string {
    const { wentWrong, closestCall, critical } = this.facts;
    if (wentWrong.empty) return this.section("What went wrong", `${this.list(wentWrong)}${closestCall === undefined ? "" : `<p>${this.v(closestCall)}</p>`}`, chip("good", "nothing"));
    const level: Level = critical > 0 ? "critical" : "warning";
    return this.section("What went wrong", this.list(wentWrong), chip(level, `${wentWrong.items.length} ${wentWrong.items.length === 1 ? "item" : "items"}`));
  }

  private changes(): string {
    const { changes } = this.facts;
    if (changes.length === 0) return `<p>Nothing was merged.</p>`;
    const withLine = changes.some(({ line }) => line !== undefined);
    const names = ["Pull request", "What it fixed", "File", ...(withLine ? ["Line"] : []), "Candidate", "Behaviour", "Merged", "Commit", "Issue"];
    const head = names.map((name) => `<th scope="col">${name}</th>`).join("");
    const rows = changes.map((change) => {
      const cells = [
        change.prUrl === undefined || change.pr === undefined ? this.v(change.prText) : this.linkOr({ label: `#${change.pr}`, url: change.prUrl }),
        `${this.v(change.ruleWords)}${change.ruleWords === change.rule ? "" : ` <span class="muted">(${this.v(change.rule)})</span>`}${change.rulePageUrl === undefined ? "" : ` ${this.link({ label: "rule", url: change.rulePageUrl })}`}`,
        `<code>${this.v(change.file)}</code>`,
        ...(withLine ? [change.line === undefined ? this.notRecorded() : String(change.line)] : []),
        change.candidate === undefined ? this.notRecorded() : `${change.candidate.number} of ${this.v(change.candidate.of)}`,
        change.behaviour === "not run" ? "no check ran" : this.v(change.behaviour),
        this.v(this.time(change.mergedAt)),
        change.commitUrl === undefined || change.commit === undefined ? this.notRecorded() : this.linkOr({ label: change.commit, url: change.commitUrl }),
        change.issueUrl === undefined ? this.notRecorded() : this.linkOr({ label: "issue", url: change.issueUrl }, change.issue),
      ];
      return `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
    });
    return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
  }

  private signOffs(): string {
    const { signOffs } = this.facts;
    if (signOffs.length === 0) return `<p class="muted">No role left a line in the log.</p>`;
    return `<div class="cards">${signOffs.map((line) => `<div class="card">${this.v(line)}</div>`).join("")}</div>`;
  }

  /** Lines of a report section, without the Slack bullets. */
  private sectionLines(id: string): string[] {
    const lines = this.facts.sections.find((section) => section.id === id)?.lines ?? [];
    return lines.map((line) => (typeof line === "string" ? line : line.text).replace(/^\s*[•◦]\s*/u, ""));
  }

  /** The runs without a token count fold into one line: the Markdown report lists them. */
  private tokens(): string {
    const missing = this.facts.spend.runsWithoutTokens;
    const raw = this.facts.sections.find(({ id }) => id === "tokens")?.lines ?? [];
    const kept = raw
      .map((line) => (typeof line === "string" ? line : line.text))
      .filter((line) => !line.startsWith("    ◦") && !line.includes("Runs without a token count"))
      .map((line) => line.replace(/^\s*[•◦]\s*/u, ""));
    const fold = missing === 0 ? "Every run had a token count." : `${missing} ${missing === 1 ? "run had" : "runs had"} no token count: listed in the Markdown report.`;
    return this.plainList([...kept, fold]);
  }

  private needs(): string {
    const { needsYou, critical } = this.facts;
    const status = needsYou.empty ? chip("good", "nothing") : chip(critical > 0 ? "critical" : "serious", `${needsYou.items.length} ${needsYou.items.length === 1 ? "item" : "items"}`);
    return this.section("Needs you", this.list(needsYou), status);
  }

  build(): string {
    const { wentWell, followUps, alsoHappened, runId } = this.facts;
    const hash = this.options.lastHash === undefined ? NOT_RECORDED : this.v(this.options.lastHash);
    const body = [
      this.header(),
      this.tiles(),
      this.needs(),
      this.timeline(),
      this.wrong(),
      ...(alsoHappened.length === 0 ? [] : [this.section("Also happened", this.plainList(alsoHappened))]),
      this.section("Every change", this.changes()),
      this.section("What went well", this.list(wentWell)),
      this.section("Night health", this.plainList(this.sectionLines("health"))),
      this.section("Sign-offs", this.signOffs()),
      this.section("Tokens and value", this.tokens()),
      this.section("Follow-ups", this.list(followUps)),
      `<footer><p>Run <code>${this.v(runId)}</code>. Newest log hash when this page was written: <code>${hash}</code>.</p><p>Check the log chain with <code>${VERIFY}</code>. The same night in Markdown: <code>runs/${this.v(this.options.markdownFile)}</code>.</p></footer>`,
    ].join("\n");
    return pageShell(`Night Crew: Morning Report ${this.v(runId)}`, body);
  }
}

const KIND_WORDS: Readonly<Record<TimelinePoint["kind"], string>> = {
  start: "start",
  merge: "merged",
  park: "parked",
  critical: "critical",
  restart: "restart",
  wait: "waiting",
  outage: "model unreachable",
  stop: "stop",
};

const swatch = (shape: string): string => `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" style="width:14px;height:14px;display:inline-block">${shape}</svg>`;

/** One HTML row of chips: a mark and its word, wrapping on a narrow screen. */
const LEGEND = [
  `<li>${swatch(`<circle cx="7" cy="7" r="6" fill="var(--c3)"/>`)}merged</li>`,
  `<li>${swatch(`<polygon points="7,0 14,7 7,14 0,7" fill="var(--c2)"/>`)}parked</li>`,
  `<li>${swatch(`<rect x="1" y="1" width="12" height="12" rx="2" fill="var(--critical)"/>`)}critical</li>`,
  `<li>${swatch(`<rect width="14" height="14" rx="3" fill="var(--c0)" opacity=".35"/>`)}waiting</li>`,
  `<li>${swatch(`<rect width="14" height="14" fill="var(--critical)" opacity=".18"/>`)}model unreachable</li>`,
  `<li>${swatch(`<line x1="7" y1="0" x2="7" y2="14" stroke="var(--fg)" stroke-width="2"/>`)}restart</li>`,
  `<li>${swatch(`<line x1="7" y1="0" x2="7" y2="14" stroke="var(--muted)" stroke-width="2" stroke-dasharray="3 2"/>`)}start and stop</li>`,
].join("");

/** One self-contained page of the night, from the report's facts only. */
export const buildDashboard = (facts: ReportFacts, options: DashboardOptions): string => new Page(facts, options).build();
