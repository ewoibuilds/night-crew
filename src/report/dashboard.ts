import { comicStory } from "./comic.js";
import { chip, escapeHtml, hero, pageShell, sectionNav, tableCard, type HeroFigure, type Level, type NavItem } from "./html.js";
import { localDate, localTime } from "./local-time.js";
import type { ReportFacts } from "./morning-report.js";
import { NOT_RECORDED, type TimelinePoint } from "./night-story.js";
import { NightPanels } from "./night-panels.js";
import { hours, LABEL, money, TONE_CHIP, W, type DashboardOptions } from "./page-parts.js";

export { DASHBOARD_CSP, escapeHtml } from "./html.js";
export { PageParts, type DashboardOptions } from "./page-parts.js";

export const VERIFY = "node dist/src/main.js verify-log";
const LEFT = 16;
const RIGHT = W - 16;
/** About how wide one character of a label is, in SVG units. */
const CHAR = LABEL * 0.56;

/** The night page's groups, in reading order: what needs me, what happened, how it compares, the detail. */
export const NIGHT_SECTIONS: readonly NavItem[] = [
  { id: "summary", label: "Summary" },
  { id: "story", label: "Story" },
  { id: "timeline", label: "Timeline" },
  { id: "agents", label: "Agents" },
  { id: "jobs", label: "Jobs" },
  { id: "rules", label: "Rules" },
  { id: "controls", label: "Controls" },
  { id: "changes", label: "Changes" },
];

/** A length in seconds as minutes and seconds, such as 0:42. */
export const clockLength = (seconds: number): string => {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

class Page extends NightPanels {
  /** The hero band: the night, the headline, the status chip and four key figures. */
  private header(): string {
    const { window, runId, tone } = this.facts;
    const status = chip(TONE_CHIP[tone].level, TONE_CHIP[tone].word);
    const headline = this.v(this.facts.headline);
    if (window === undefined) {
      return hero({ title: "Night Crew, a night with no times in its log", sub: `Run <code>${this.v(runId)}</code>`, headline, status, figures: this.heroFigures() });
    }
    const zone = localTime(window.start, this.options.timeZone).split(" ").slice(1).join(" ");
    const span = `${this.v(this.time(window.start))} to ${this.v(this.time(window.end))}`;
    return hero({
      title: `Night Crew, night of ${this.v(localDate(window.start, this.options.timeZone))}`,
      sub: `Run <code>${this.v(runId)}</code>, ${span}, times in ${this.v(zone)}`,
      headline,
      status,
      figures: this.heroFigures(),
    });
  }

  /** Merged, SonarQube open before to after with the change, parked, and cost per merged fix: the same figures as the tiles. */
  private heroFigures(): HeroFigure[] {
    const { openBefore, openAfter, parked, changes } = this.facts;
    const merged = new Set(changes.map(({ prText }) => prText)).size;
    const count = (value: number | undefined): string => (value === undefined ? this.notRecorded() : String(value));
    const removed = openBefore !== undefined && openAfter !== undefined ? openBefore - openAfter : undefined;
    const change = removed === undefined ? "" : removed === 0 ? "no change" : removed > 0 ? `${removed} fewer` : `${-removed} more`;
    const [, perFix] = this.costFigures();
    return [
      { label: "Merged", value: String(merged), note: merged === 1 ? "pull request" : "pull requests" },
      { label: "SonarQube open, before to after", value: `${count(openBefore)}&nbsp;&rarr;&nbsp;${count(openAfter)}`, note: change },
      { label: "Parked", value: String(parked) },
      { label: "Cost per merged fix", value: perFix.value, note: perFix.note },
    ];
  }

  /** The strip of the night, inline: the page's CSP allows images only as data. */
  private story(): string {
    const { timeZone, mask } = this.options;
    const { heading, figure } = comicStory(this.facts, { ...(timeZone === undefined ? {} : { timeZone }), mask });
    return this.section(heading, figure);
  }

  /** The voice note, when its file is beside the page: its length when known, a player, a plain link and the transcript. */
  private voice(): string {
    const { voice } = this.options;
    if (voice === undefined) return "";
    const file = escapeHtml(voice.wav);
    const length = voice.seconds === undefined ? "" : `<p class="length">Length ${clockLength(voice.seconds)}</p>`;
    const transcript =
      voice.lines.length === 0 ? "" : `<details><summary>Read the briefing</summary><ul>${voice.lines.map((line) => `<li>${this.v(line)}</li>`).join("")}</ul></details>`;
    return this.section(
      "The morning briefing",
      `<div class="briefing">${length}<audio controls preload="none" src="${file}">This browser plays no audio here.</audio><p><a href="${file}" rel="noopener noreferrer" download>Download the briefing</a></p>${transcript}</div>`,
    );
  }


  private tile(label: string, value: string, note = ""): string {
    return `<div class="tile"><div class="label">${label}</div><div class="value">${value}</div>${note === "" ? "" : `<div class="note">${note}</div>`}</div>`;
  }

  /** The cost and the cost per merged fix: a short figure, and over how many runs it is in the note. */
  private costFigures(): [{ value: string; note: string }, { value: string; note: string }] {
    const { usdMicros, runs, runsWithUsd, merged } = this.facts.spend;
    const counted = runsWithUsd === runs ? `all ${runs} runs counted` : `${runsWithUsd} of ${runs} runs counted`;
    if (runsWithUsd === 0) {
      return [
        { value: this.notRecorded(), note: "no run reported a cost" },
        { value: this.notRecorded(), note: merged === 0 ? "no fix merged" : "no run reported a cost" },
      ];
    }
    return [
      { value: money(usdMicros), note: `API prices, ${counted}` },
      merged === 0 ? { value: "none", note: "no fix merged" } : { value: money(usdMicros / merged), note: `API prices, ${counted}` },
    ];
  }

  private costTiles(): string[] {
    const [cost, perFix] = this.costFigures();
    return [this.tile("Cost", cost.value, cost.note), this.tile("Cost per merged fix", perFix.value, perFix.note)];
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
    const svg = `<svg class="wide" viewBox="0 0 ${W} 210" role="img" aria-label="The night from ${this.v(this.time(window.start))} to ${this.v(this.time(window.end))}">${this.axis(start, end, x, 40, 176)}${marks}${labels}</svg>`;
    const rows = timeline
      .map(({ ms, endMs, label, kind }) => `<li>${this.clock(ms)}${endMs === undefined ? "" : ` to ${this.clock(endMs)}`}: ${KIND_WORDS[kind]}, ${this.v(label)}</li>`)
      .join("");
    return this.section(
      "The night",
      `<div class="card"><div class="scroll">${svg}</div><ul class="legend">${LEGEND}</ul></div><details><summary>The night as a list</summary><ol>${rows}</ol></details>`,
    );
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
    return tableCard(`<table><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table>`, 880);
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
    const parts: Readonly<Record<string, readonly string[]>> = {
      summary: [this.decide(), this.needs(), this.tiles(), this.sonar()],
      story: [this.story(), this.voice()],
      timeline: [this.timeline(), ...(alsoHappened.length === 0 ? [] : [this.section("Also happened", this.plainList(alsoHappened))])],
      agents: [this.lanes(), this.section("Sign-offs", this.signOffs()), this.section("Night health", this.plainList(this.sectionLines("health")))],
      jobs: [this.ended(), this.parkedWhy(), this.wrong(), this.section("What went well", this.list(wentWell))],
      rules: [this.scorecard()],
      controls: [this.switches()],
      changes: [this.section("Every change", this.changes()), this.section("Follow-ups", this.list(followUps)), this.section("Tokens and value", this.tokens())],
    };
    const body = [
      ...NIGHT_SECTIONS.map(({ id, label }) => this.group(id, label, parts[id] ?? [])),
      `<footer><p>Run <code>${this.v(runId)}</code>. Newest log hash when this page was written: <code>${hash}</code>.</p><p>Check the log chain with <code>${VERIFY}</code>. The same night in Markdown: <code>runs/${this.v(this.options.markdownFile)}</code>.</p></footer>`,
    ].join("\n");
    return pageShell(`Night Crew: Morning Report ${this.v(runId)}`, body, `${this.header()}${sectionNav(NIGHT_SECTIONS)}`);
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
