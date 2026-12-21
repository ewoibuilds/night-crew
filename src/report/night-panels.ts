import { chip, numbersTable, OTHER, switchChip, tableCard } from "./html.js";
import { criticalBody, notTriedWords, type Flag, type LaneRole, type LaneSpan, type RuleScore } from "./night-charts.js";
import type { ReportList } from "./morning-report.js";
import { duration, NOT_RECORDED, type ReportItem } from "./night-story.js";
import { barPath, LABEL, n, PageParts, W } from "./page-parts.js";
import { ruleWords } from "./rule-words.js";
import type { SwitchState } from "./switches.js";

/** Colour follows the outcome on every chart. */
const OUTCOME_FILL = { merged: "var(--c3)", held: "var(--c4)", parked: "var(--c2)", skipped: "var(--c1)", other: OTHER } as const;
const WORK_FILL = "var(--c1)";

const ROW = 36;
const LANE_TOP = 16;
const LANE_LEFT = 128;
const LANE_RIGHT = W - 16;

/** A span's colour from its fixed result words. */
function spanFill(result: string): string {
  if (/\bmerged\b/u.test(result)) return OUTCOME_FILL.merged;
  if (/\bheld\b/u.test(result)) return OUTCOME_FILL.held;
  if (/parked|failed|quarantined/u.test(result)) return OUTCOME_FILL.parked;
  if (/\bpassed\b/u.test(result)) return OUTCOME_FILL.merged;
  return WORK_FILL;
}

const swatch = (fill: string, extra = ""): string =>
  `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" style="width:14px;height:14px;display:inline-block"><rect width="14" height="14" rx="3" fill="${fill}"${extra}/></svg>`;

const legend = (items: readonly (readonly [string, string])[]): string => `<ul class="legend">${items.map(([mark, word]) => `<li>${mark}${word}</li>`).join("")}</ul>`;

const percent = (rate: number): string => `${Math.round(rate * 100)}%`;

/** The charts, the decision panel and the switches: shared by the night page and the crew dashboard. */
export class NightPanels extends PageParts {
  /**
   * One card per flag, most urgent first: a chip with an icon and the level word, then title, why, suggestion, link.
   * Given the Needs-you list (the night page), the panel holds each of its lines once: on the card of the flag made from
   * it, and a line no flag was made from gets a card of its own, so no second panel repeats the same things.
   */
  decide(title = "Decide this morning", needs?: ReportList): string {
    const { flags } = this.facts.charts;
    const lines = needs === undefined || needs.empty ? [] : needs.items;
    if (flags.length === 0 && lines.length === 0) return this.section(title, `<div class="card calm">${chip("good", "nothing")}<span>Nothing here needs a person this morning.</span></div>`);
    const used = new Set<number>();
    const take = (text: string | undefined): ReportItem | undefined => {
      const at = text === undefined ? -1 : lines.findIndex((item, index) => !used.has(index) && item.text === text);
      if (at < 0) return undefined;
      used.add(at);
      return lines[at];
    };
    const cards = flags.map((flag) => this.flagCard(flag, take(flag.need)));
    const alone = lines.filter((_, index) => !used.has(index)).map((item) => this.needCard(item));
    return this.section(title, `<div class="cards attention">${[...cards, ...alone].join("")}</div>`);
  }

  /**
   * One flag: a coloured left edge by level, the level chip, the title, the reason and the suggestion. With the
   * Needs-you line it was made from, the line takes the reason's place when it holds the reason or the suggestion (it is
   * then the whole statement), else it follows the reason; a suggestion the line already holds is not repeated.
   * A critical card's reason does not repeat "Critical: " and its title. A grouped card (with `links`) spans the row and
   * leaves the Needs-you line out: its list names every item, as a link or, without a URL, as plain text.
   */
  flagCard({ level, title, why, suggestion, link, links }: Flag, need?: ReportItem): string {
    const shown = link === undefined ? "" : this.link(link);
    const grouped = links !== undefined && links.length > 0;
    const body = (text: string): string => (level === "critical" ? criticalBody(text, title) : text);
    const shownUrls = new Set([...(link === undefined ? [] : [link.url])]);
    const needLine = need === undefined ? "" : this.needLine({ ...need, text: body(need.text) }, shownUrls);
    const list = (links ?? []).map(({ label, url }) => (url === undefined ? "" : this.link({ label, url })) || this.v(label));
    const saysDo = !grouped && need !== undefined && need.text.includes(suggestion);
    const reasons = need === undefined || grouped ? [this.v(body(why))] : need.text.includes(why) || saysDo ? [needLine] : [this.v(body(why)), needLine];
    return [
      `<div class="card flag ${level}${grouped ? " grouped" : ""}">`,
      `<div>${chip(level)}</div>`,
      `<div class="title">${this.v(title)}</div>`,
      ...reasons.map((reason) => `<div class="why">${reason}</div>`),
      list.length === 0 ? "" : `<ul class="links">${list.map((item) => `<li>${item}</li>`).join("")}</ul>`,
      saysDo ? "" : `<div class="do">${this.v(suggestion)}</div>`,
      shown === "" ? "" : `<div class="small">${shown}</div>`,
      `</div>`,
    ].join("");
  }

  /** A Needs-you line no flag was made from: critical when it is a critical item, else serious. */
  private needCard(need: ReportItem): string {
    const level = /^Critical: /u.test(need.text) ? "critical" : "serious";
    return `<div class="card flag ${level}"><div>${chip(level)}</div><div class="title">${this.needLine(need)}</div></div>`;
  }

  /** A Needs-you line with its links, leaving out the links its flag card already shows. */
  private needLine({ text, links }: ReportItem, shownUrls: ReadonlySet<string> = new Set()): string {
    const extra = (links ?? []).filter(({ url }) => !shownUrls.has(url)).map((link) => this.link(link)).filter((html) => html !== "");
    return `${this.v(text)}${extra.length === 0 ? "" : ` (${extra.join(", ")})`}`;
  }

  /** One row per role across the night's window; each job a span, each handoff a thin connector. */
  lanes(): string {
    const { lanes, handoffs } = this.facts.charts;
    const { window, timeline } = this.facts;
    const title = "Agent lanes";
    if (window === undefined || lanes.length === 0) return this.section(title, `<p class="muted">No role wrote a line about a job.</p>`);
    const start = Date.parse(window.start);
    const end = Math.max(Date.parse(window.end), start + 1);
    const x = (ms: number): number => LANE_LEFT + ((Math.min(Math.max(ms, start), end) - start) / (end - start)) * (LANE_RIGHT - LANE_LEFT);
    const row = new Map<LaneRole, number>(lanes.map(({ role }, index) => [role, index]));
    const mid = (role: LaneRole): number => LANE_TOP + (row.get(role) ?? 0) * ROW + ROW / 2;
    const bottom = LANE_TOP + lanes.length * ROW;
    const parts: string[] = [this.axis(start, end, x, LANE_TOP, bottom)];
    for (const { role } of lanes) {
      parts.push(`<line x1="${LANE_LEFT}" y1="${n(mid(role) + ROW / 2)}" x2="${LANE_RIGHT}" y2="${n(mid(role) + ROW / 2)}" stroke="var(--grid)"/>`);
      parts.push(`<text x="8" y="${n(mid(role) + 5)}" font-size="${LABEL}">${role}</text>`);
    }
    for (const point of timeline) {
      const at = x(point.ms);
      const hover = `<title>${this.v(this.clock(point.ms))} ${point.kind === "outage" ? (point.service === undefined ? "model unreachable" : `${point.service} not answering`) : "restart"}: ${this.v(point.label)}</title>`;
      if (point.kind === "outage") parts.push(`<rect x="${n(at)}" y="${LANE_TOP}" width="${n(Math.max(3, x(point.endMs ?? point.ms) - at))}" height="${bottom - LANE_TOP}" fill="var(--critical)" opacity=".12">${hover}</rect>`);
      if (point.kind === "restart") parts.push(`<line x1="${n(at)}" y1="${LANE_TOP}" x2="${n(at)}" y2="${bottom}" stroke="var(--fg)" stroke-width="2">${hover}</line>`);
    }
    for (const { job, from, to, fromMs, toMs } of handoffs) {
      parts.push(
        `<line x1="${n(x(fromMs))}" y1="${n(mid(from))}" x2="${n(x(toMs))}" y2="${n(mid(to))}" stroke="var(--muted)" stroke-width="1" opacity=".5"><title>${this.v(job)}: ${from} to ${to} at ${this.v(this.clock(toMs))}</title></line>`,
      );
    }
    for (const { role, spans } of lanes) {
      for (const span of spans) parts.push(this.span(span, x(span.from), x(span.to), mid(role)));
    }
    const svg = `<svg class="wide" viewBox="0 0 ${W} ${bottom + 34}" role="img" aria-label="Agent lanes from ${this.v(this.time(window.start))} to ${this.v(this.time(window.end))}">${parts.join("")}</svg>`;
    const keys = legend([
      [swatch(WORK_FILL), "working"],
      [swatch(OUTCOME_FILL.merged), "passed or merged"],
      [swatch(OUTCOME_FILL.parked), "failed or parked"],
      [swatch(OUTCOME_FILL.held), "held for a person"],
      [swatch("var(--critical)", ' opacity=".18"'), "model unreachable"],
      [`<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" style="width:14px;height:14px;display:inline-block"><line x1="7" y1="0" x2="7" y2="14" stroke="var(--fg)" stroke-width="2"/></svg>`, "restart"],
    ]);
    const rows = lanes.map(({ role, spans }) => [
      role,
      String(spans.length),
      String(new Set(spans.map(({ job }) => job)).size),
      duration(spans.reduce((sum, { from, to }) => sum + (to - from), 0)),
      String(handoffs.filter(({ from }) => from === role).length),
    ]);
    return this.section(
      title,
      `<div class="card"><div class="scroll">${svg}</div>${keys}<p class="caption">Each row is an Omega agent. A line between rows is one job handed from one agent to the next.</p></div>${numbersTable(["Role", "Spans", "Jobs", "Time on jobs", "Handoffs to the next role"], rows, new Set([1, 2, 4]))}`,
    );
  }

  /** How many times each role handed a job to the next, from the recorded handoffs only. */
  handoffPairs(): string {
    const { handoffPairs } = this.facts.charts;
    const title = "Handoffs by pair";
    if (handoffPairs.length === 0) return this.section(title, `<p class="muted">No handoff was recorded.</p>`);
    const rows = handoffPairs.map(({ from, to, count }) => [`${from} to ${to}`, String(count)]);
    const total = handoffPairs.reduce((sum, { count }) => sum + count, 0);
    const body = rows.map(([pair, count]) => `<tr><td>${this.v(pair)}</td><td class="num">${count}</td></tr>`).join("");
    return this.section(
      title,
      tableCard(`<table><thead><tr><th scope="col">From and to</th><th scope="col" class="num">Handoffs</th></tr></thead><tbody>${body}</tbody></table>`, 0) +
        `<p class="caption">${total} ${total === 1 ? "handoff" : "handoffs"} through the Omega mailbox tonight.</p>`,
    );
  }

  private span({ job, rule, result, from, to }: LaneSpan, x1: number, x2: number, mid: number): string {
    const hover = `<title>${this.v(job)}: ${this.v(ruleWords(rule))}, ${this.v(result)}, ${this.v(this.clock(from))} to ${this.v(this.clock(to))}</title>`;
    return `<rect x="${n(x1)}" y="${n(mid - 8)}" width="${n(Math.max(4, x2 - x1))}" height="16" rx="4" fill="${spanFill(result)}">${hover}</rect>`;
  }

  /** One stacked bar of how the jobs ended, each segment named with its count below it. */
  ended(): string {
    const { merged, held, parked, skipped, superseded, alreadyHadPr, open } = this.facts.charts.outcomes;
    const title = "How the jobs ended";
    const segments = [
      { word: "merged", count: merged, fill: OUTCOME_FILL.merged },
      { word: "held for a person", count: held, fill: OUTCOME_FILL.held },
      { word: "parked", count: parked, fill: OUTCOME_FILL.parked },
      { word: "skipped", count: skipped, fill: OUTCOME_FILL.skipped },
      { word: "already had a pull request", count: alreadyHadPr, fill: OUTCOME_FILL.skipped },
      { word: "other (superseded or still open)", count: superseded + open, fill: OUTCOME_FILL.other },
    ];
    const total = segments.reduce((sum, { count }) => sum + count, 0);
    if (total === 0) return this.section(title, `<p class="muted">No job was worked on.</p>`);
    const shown = segments.filter(({ count }) => count > 0);
    const room = W - 2 * (shown.length - 1);
    let at = 0;
    const marks = shown.map(({ word, count, fill }, index) => {
      const width = (count / total) * room;
      const hover = `<title>${count} ${word}</title>`;
      const mark = index === shown.length - 1 ? `<path d="${barPath(at, 0, width, 32)}" fill="${fill}">${hover}</path>` : `<rect x="${n(at)}" y="0" width="${n(width)}" height="32" fill="${fill}">${hover}</rect>`;
      at += width + 2;
      return mark;
    });
    const svg = `<svg viewBox="0 0 ${W} 32" role="img" aria-label="${total} jobs: ${shown.map(({ count, word }) => `${count} ${word}`).join(", ")}">${marks.join("")}</svg>`;
    const keys = legend(segments.map(({ word, count, fill }) => [swatch(fill), `<strong>${count}</strong>&nbsp;${word}`]));
    const rows = segments.map(({ word, count }) => [word, String(count)]);
    return this.section(title, `<div class="card">${svg}${keys}</div>${numbersTable(["Outcome", "Jobs"], rows, new Set([1]))}`);
  }

  /** Bars by park reason, most first, the value at the bar end. */
  parkedWhy(): string {
    const { parkedBy } = this.facts.charts.outcomes;
    const title = "Why jobs were parked";
    if (parkedBy.length === 0) return this.section(title, `<p class="muted">No job was parked.</p>`);
    const most = Math.max(...parkedBy.map(({ count }) => count));
    const left = 360;
    const room = W - left - 60;
    const bars = parkedBy.map(({ words, count }, index) => {
      const y = index * 34;
      const width = Math.max(4, (count / most) * room);
      return [
        `<text x="${left - 12}" y="${y + 21}" font-size="${LABEL}" text-anchor="end">${this.v(words)}</text>`,
        `<path d="${barPath(left, y + 6, width, 22)}" fill="${OUTCOME_FILL.parked}"><title>${count} parked: ${this.v(words)}</title></path>`,
        `<text x="${n(left + width + 8)}" y="${y + 22}" font-size="${LABEL}">${count}</text>`,
      ].join("");
    });
    const svg = `<svg viewBox="0 0 ${W} ${parkedBy.length * 34}" role="img" aria-label="Parked jobs by reason">${bars.join("")}</svg>`;
    const rows = parkedBy.map(({ words, group, count }) => [this.v(words), group, String(count)]);
    return this.section(title, `<div class="card">${svg}</div>${numbersTable(["Reason", "Group", "Jobs"], rows, new Set([2]))}`);
  }

  /** One row per rule, with an inline success bar and the night's suggestion. */
  scorecard(): string {
    const { ruleScores, suggestions, switches } = this.facts.charts;
    const title = "Rule scorecard";
    if (ruleScores.length === 0) return this.section(title, `<p class="muted">No rule was worked on.</p>`);
    const head = ["Rule", "Jobs", "Skipped", "Merged", "Parked", "Refusals", "Gate fails", "Success", "Mode now", "Suggestion"];
    const numeric = new Set([1, 2, 3, 4, 5, 6]);
    const rows = ruleScores.map((score) => {
      const advice = suggestions.filter(({ rule }) => rule === score.rule).map(({ advice: words }) => this.v(words));
      const modes = [...new Set(switches.rules.filter(({ rule }) => rule === score.rule).map(({ mode }) => mode))].sort((a, b) => a.localeCompare(b, "en"));
      const cells = [
        `${this.v(score.words)}${score.words === score.rule ? "" : ` <span class="muted small">${this.v(score.rule)}</span>`}`,
        String(score.jobs),
        String(score.skipped),
        String(score.merged),
        String(score.parked),
        String(score.refusals),
        String(score.gateFails),
        this.success(score),
        modes.length === 0 ? this.notRecorded() : modes.map((mode) => switchChip(mode === "automerge", mode)).join(" "),
        advice.length === 0 ? `<span class="muted">none</span>` : advice.join("; "),
      ];
      return `<tr>${cells.map((cell, index) => `<td${numeric.has(index) ? ' class="num"' : ""}>${cell}</td>`).join("")}</tr>`;
    });
    const header = head.map((name, index) => `<th scope="col"${numeric.has(index) ? ' class="num"' : ""}>${name}</th>`).join("");
    return this.section(
      title,
      `${tableCard(`<table><thead><tr>${header}</tr></thead><tbody>${rows.join("")}</tbody></table>`, 960)}<p class="caption">Jobs counts the jobs with at least one Fixer attempt; Success is merged over those. Skipped holds the rest: skipped by policy or the limits, or superseded, never a failure. A suggestion is never applied: the table in src/config/autonomy.ts decides.</p>`,
    );
  }

  /** Merged over tried jobs with a bar, or why there is no rate. */
  protected success(score: RuleScore): string {
    if (score.successRate === undefined) return `<span class="muted">${score.jobs === 0 ? notTriedWords(score) : NOT_RECORDED}</span>`;
    return `<span class="meter" aria-hidden="true"><span style="width:${Math.round(score.successRate * 100)}%"></span></span>${percent(score.successRate)}`;
  }

  /** A switch in the control room: its name, a large on or off state with an icon and a word, what it does, the command. */
  private switchCard(name: string, state: SwitchState): string {
    const shown = state.on === undefined ? chip("warning", state.word) : switchChip(state.on, state.word);
    return `<div class="card switch"><div class="label">${name}</div><div>${shown}</div><div class="why">${this.v(state.why)}</div><div class="small muted">To change it:</div><pre class="cmd"><code>${this.v(state.command)}</code></pre></div>`;
  }

  /**
   * The switches as the log last read them, with the commands a person runs. Text only: nothing here changes anything.
   * The night page shows the kinds of change only (its scorecard has each rule's mode); the crew dashboard adds the
   * rule table, folded under "Rule modes".
   */
  switches(ruleTable: "none" | "folded" = "none"): string {
    const { crew, merges, schedule, kinds, rules } = this.facts.charts.switches;
    const scheduleCard = [
      `<div class="card switch"><div class="label">Schedule</div>`,
      `<div><span class="chip"><span class="icon" aria-hidden="true">?</span>read on the host</span></div>`,
      `<div class="why">${this.v(schedule.why)}</div>`,
      `<div class="small muted">To read or change it:</div>`,
      schedule.commands.map((command) => `<pre class="cmd"><code>${this.v(command)}</code></pre>`).join(""),
      `</div>`,
    ].join("");
    const kindChips = kinds.map(({ kind, mode }) => switchChip(mode === "automerge", `${kind}: ${mode}`)).join("");
    const ruleRows = rules.map(({ rule, words, scope, mode, suggestion }) => {
      const name = `${this.v(words)}${words === rule ? "" : ` <span class="muted small">${this.v(rule)}</span>`}`;
      return `<tr><td>${name}</td><td>${this.v(scope)}</td><td>${switchChip(mode === "automerge", mode)}</td><td>${suggestion === undefined ? `<span class="muted">none</span>` : this.v(suggestion)}</td></tr>`;
    });
    const table =
      ruleTable === "none" || ruleRows.length === 0
        ? ""
        : `<details><summary>Rule modes</summary>${tableCard(`<table><thead><tr><th scope="col">Rule</th><th scope="col">Where</th><th scope="col">Mode</th><th scope="col">Latest night's suggestion</th></tr></thead><tbody>${ruleRows.join("")}</tbody></table>`, 560)}</details>`;
    return this.section(
      "Switches",
      [
        `<div class="control-room"><div class="controls">${this.switchCard("Crew", crew)}${this.switchCard("Merges", merges)}${scheduleCard}</div>`,
        `<h4>Rules by kind of change</h4><div class="chips">${kindChips}</div>${table}`,
        `<p class="caption">This page changes nothing. A person runs a command above from the crew's folder; rule modes change only by pull request (${this.v("src/config/autonomy.ts")}).</p></div>`,
      ].join(""),
    );
  }
}
