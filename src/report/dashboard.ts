import { isAllowedLink, type LinkSettings } from "../domain/links.js";
import type { Mask } from "../runlog/mask.js";
import { localTime } from "./local-time.js";
import type { ReportFacts, ReportList } from "./morning-report.js";
import { NOT_RECORDED, utcClock, type ReportLink, type TimelinePoint } from "./night-story.js";

/** No script, no request: inline styles only, images only as data, nothing else from anywhere. */
export const DASHBOARD_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`;

const VERIFY = "node dist/src/main.js verify-log";

/** The one escape for every value that goes into the page, in text or in an attribute. */
export const escapeHtml = (value: unknown): string =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export interface DashboardOptions {
  readonly timeZone: string | undefined;
  readonly links: LinkSettings;
  readonly mask: Mask;
  /** The Markdown report beside it, below `runs/`. */
  readonly markdownFile: string;
  /** The hash of the newest log line when the page was written. */
  readonly lastHash?: string;
}

const CSS = `
:root{color-scheme:light dark;--bg:#fbfbf8;--fg:#1d2126;--muted:#545b64;--card:#ffffff;--line:#d9dcd6;--ok:#1d7a4f;--warn:#8a5a00;--bad:#b3261e;--wait:#8a9099;--accent:#2b5c8a}
@media (prefers-color-scheme:dark){:root{--bg:#15181c;--fg:#e8eaed;--muted:#aab1ba;--card:#1e2227;--line:#363c44;--ok:#5fd39a;--warn:#f0b54a;--bad:#ff8a80;--wait:#8d949e;--accent:#8ab8e6}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:1200px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:1.4rem;margin:0}
h2{font-size:1.1rem;margin:32px 0 8px;border-bottom:1px solid var(--line);padding-bottom:4px}
.night{color:var(--muted);margin:4px 0 16px}
.headline{font-size:1.6rem;line-height:1.3;margin:8px 0 24px;font-weight:600}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px}
.tile .label{color:var(--muted);font-size:.85rem}
.tile .value{font-size:1.4rem;font-weight:600}
.bar{height:8px;background:var(--line);border-radius:4px;margin-top:4px}
.bar span{display:block;height:8px;border-radius:4px;background:var(--accent)}
ul{padding-left:20px}
li{margin:4px 0}
a{color:var(--accent)}
.tag{display:inline-block;font-size:.75rem;font-weight:700;border:1px solid currentColor;border-radius:4px;padding:0 4px;margin-right:6px}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.muted{color:var(--muted)}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:.9rem}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;font-size:.95rem}
svg{width:100%;height:auto;display:block}
svg text{fill:var(--fg);font:11px system-ui,sans-serif}
.legend{display:flex;flex-wrap:wrap;gap:12px;font-size:.85rem;color:var(--muted);margin-top:4px}
footer{margin-top:40px;color:var(--muted);font-size:.85rem;word-break:break-all}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
`;

class Page {
  constructor(
    private readonly facts: ReportFacts,
    private readonly options: DashboardOptions,
  ) {}

  /** A value from the log or the settings: masked, then escaped. */
  private v(value: unknown): string {
    return escapeHtml(this.options.mask(String(value ?? "")));
  }

  /** A link only to the allowed hosts; otherwise nothing. */
  link({ url, label }: ReportLink): string {
    if (!isAllowedLink(url, this.options.links) || this.options.mask(url) !== url) return "";
    return `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${this.v(label)}</a>`;
  }

  private linkOr(link: ReportLink | undefined): string {
    const shown = link === undefined ? "" : this.link(link);
    return shown === "" ? `<span class="muted">${NOT_RECORDED}</span>` : shown;
  }

  private list({ items }: ReportList, tag?: { readonly word: string; readonly css: string }): string {
    const lines = items.map(({ text, links }) => {
      const shown = (links ?? []).map((link) => this.link(link)).filter((html) => html !== "");
      const mark = tag === undefined ? "" : `<span class="tag ${tag.css}">${tag.word}</span>`;
      return `<li>${mark}${this.v(text)}${shown.length === 0 ? "" : ` (${shown.join(", ")})`}</li>`;
    });
    return `<ul>${lines.join("")}</ul>`;
  }

  private time(utc: string | undefined): string {
    return utc === undefined ? NOT_RECORDED : localTime(utc, this.options.timeZone);
  }

  private header(): string {
    const { window, runId } = this.facts;
    const night =
      window === undefined
        ? "The log holds no times for this run."
        : `${this.v(window.start.slice(0, 10))}, ${this.v(this.time(window.start))} to ${this.v(this.time(window.end))} (${utcClock(Date.parse(window.start))} to ${utcClock(Date.parse(window.end))} UTC)`;
    return `<header><h1>Night Crew: the night of run <code>${this.v(runId)}</code></h1><p class="night">${night}</p><p class="headline">${this.v(this.facts.headline)}</p></header>`;
  }

  private tile(label: string, value: string, status?: { readonly word: string; readonly css: string }, extra = ""): string {
    const word = status === undefined ? "" : `<span class="tag ${status.css}">${status.word}</span>`;
    return `<div class="tile"><div class="label">${label}</div><div class="value">${word}${value}</div>${extra}</div>`;
  }

  private tiles(): string {
    const { openBefore, openAfter, workedMs, cost, costPerFix, held, parked, critical, changes } = this.facts;
    const most = Math.max(openBefore ?? 0, openAfter ?? 0, 1);
    const bar = (count: number | undefined): string =>
      count === undefined ? "" : `<div class="bar" aria-hidden="true"><span style="width:${Math.round((count / most) * 100)}%"></span></div>`;
    const count = (value: number | undefined): string => (value === undefined ? `<span class="muted">${NOT_RECORDED}</span>` : String(value));
    const recorded = (text: string): string => (text === "not reported" || text === "not recorded" ? `<span class="muted">${NOT_RECORDED}</span>` : this.v(text));
    const merged = new Set(changes.map(({ prText }) => prText)).size;
    return `<section aria-label="At a glance"><h2>At a glance</h2><div class="tiles">${[
      this.tile("SonarQube open before", count(openBefore), undefined, bar(openBefore)),
      this.tile("SonarQube open after", count(openAfter), undefined, bar(openAfter)),
      this.tile("Merged", String(merged), merged > 0 ? { word: "OK", css: "ok" } : undefined),
      this.tile("Held for a person", String(held), held > 0 ? { word: "WAITS", css: "warn" } : undefined),
      this.tile("Parked", String(parked), parked > 0 ? { word: "PARKED", css: "warn" } : undefined),
      this.tile("Critical", String(critical), critical > 0 ? { word: "CRITICAL", css: "bad" } : { word: "NONE", css: "ok" }),
      this.tile("Hours worked", workedMs === undefined ? `<span class="muted">${NOT_RECORDED}</span>` : `${(workedMs / 3_600_000).toFixed(1)} h`),
      this.tile("Cost", recorded(cost)),
      this.tile("Cost per merged fix", recorded(costPerFix)),
    ].join("")}</div></section>`;
  }

  private timeline(): string {
    const { window, timeline } = this.facts;
    if (window === undefined || timeline.length === 0) return `<section><h2>The night</h2><p class="muted">The log holds no times to draw.</p></section>`;
    const start = Date.parse(window.start);
    const end = Math.max(Date.parse(window.end), start + 1);
    const x = (ms: number): number => Math.round(20 + ((Math.min(Math.max(ms, start), end) - start) / (end - start)) * 960);
    const marks = timeline.map((point) => this.mark(point, x)).join("");
    const axis = `<line x1="20" y1="140" x2="980" y2="140" stroke="var(--line)"/><text x="20" y="156">${utcClock(start)} UTC</text><text x="980" y="156" text-anchor="end">${utcClock(end)} UTC</text>`;
    const rows = timeline.map(({ ms, endMs, label, kind }) => `<li>${utcClock(ms)}${endMs === undefined ? "" : ` to ${utcClock(endMs)}`} UTC: <span class="tag">${KIND_WORDS[kind]}</span>${this.v(label)}</li>`).join("");
    const legend = [
      `<span><svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="5" fill="var(--ok)"/></svg> merged</span>`,
      `<span><svg width="12" height="12" aria-hidden="true"><polygon points="6,0 12,6 6,12 0,6" fill="var(--warn)"/></svg> parked</span>`,
      `<span><svg width="12" height="12" aria-hidden="true"><rect width="12" height="12" fill="var(--bad)"/></svg> critical</span>`,
      `<span><svg width="12" height="12" aria-hidden="true"><rect width="12" height="12" fill="var(--wait)" opacity=".4"/></svg> waiting</span>`,
      `<span><svg width="12" height="12" aria-hidden="true"><rect width="12" height="12" fill="var(--bad)" opacity=".2"/></svg> model unreachable</span>`,
      `<span><svg width="12" height="12" aria-hidden="true"><line x1="6" y1="0" x2="6" y2="12" stroke="var(--fg)" stroke-width="2"/></svg> restart</span>`,
    ].join("");
    return `<section><h2>The night</h2><svg viewBox="0 0 1000 165" role="img" aria-label="The night from ${utcClock(start)} to ${utcClock(end)} UTC">${axis}${marks}</svg><div class="legend">${legend}</div><details><summary>The night as a list</summary><ol>${rows}</ol></details></section>`;
  }

  private mark({ ms, endMs, kind, label }: TimelinePoint, x: (ms: number) => number): string {
    const title = `<title>${utcClock(ms)} UTC ${KIND_WORDS[kind]}: ${this.v(label)}</title>`;
    const at = x(ms);
    const width = Math.max(2, x(endMs ?? ms) - at);
    switch (kind) {
      case "wait":
        return `<rect x="${at}" y="62" width="${width}" height="26" fill="var(--wait)" opacity=".4">${title}</rect>`;
      case "outage":
        return `<g>${title}<rect x="${at}" y="36" width="${width}" height="96" fill="var(--bad)" opacity=".2"/><text x="${at + 2}" y="130">model unreachable</text></g>`;
      case "merge":
        return `<g>${title}<circle cx="${at}" cy="75" r="6" fill="var(--ok)"/><text x="${at}" y="58" text-anchor="middle">${this.v(label)}</text></g>`;
      case "park":
        return `<polygon points="${at},94 ${at + 6},100 ${at},106 ${at - 6},100" fill="var(--warn)">${title}</polygon>`;
      case "critical":
        return `<g>${title}<rect x="${at - 5}" y="110" width="10" height="10" fill="var(--bad)"/><text x="${at}" y="119" text-anchor="middle" style="fill:#fff">!</text></g>`;
      case "restart":
        return `<g>${title}<line x1="${at}" y1="20" x2="${at}" y2="138" stroke="var(--fg)" stroke-width="2"/><text x="${at + 4}" y="30">${this.v(label)}</text></g>`;
      case "start":
      case "stop":
        return `<g>${title}<line x1="${at}" y1="40" x2="${at}" y2="138" stroke="var(--muted)" stroke-dasharray="3 3"/><text x="${at}" y="14" text-anchor="${kind === "start" ? "start" : "end"}">${this.v(label)}</text></g>`;
    }
  }

  private wrong(): string {
    const { wentWrong, closestCall } = this.facts;
    if (!wentWrong.empty) return this.list(wentWrong, { word: "WRONG", css: "warn" });
    return `${this.list(wentWrong, { word: "OK", css: "ok" })}${closestCall === undefined ? "" : `<p>${this.v(closestCall)}</p>`}`;
  }

  private changes(): string {
    const { changes } = this.facts;
    if (changes.length === 0) return `<p>Nothing was merged.</p>`;
    const head = ["Pull request", "What it fixed", "File", "Line", "Candidate", "Behaviour", "Merged", "Commit", "Issue"].map((name) => `<th scope="col">${name}</th>`).join("");
    const rows = changes.map((change) => {
      const cells = [
        change.prUrl === undefined || change.pr === undefined ? this.v(change.prText) : this.linkOr({ label: `#${change.pr}`, url: change.prUrl }),
        `${this.v(change.ruleWords)}${change.ruleWords === change.rule ? "" : ` <span class="muted">(${this.v(change.rule)})</span>`}${change.rulePageUrl === undefined ? "" : ` ${this.link({ label: "rule", url: change.rulePageUrl })}`}`,
        `<code>${this.v(change.file)}</code>`,
        change.line === undefined ? `<span class="muted">${NOT_RECORDED}</span>` : String(change.line),
        change.candidate === undefined ? `<span class="muted">${NOT_RECORDED}</span>` : `${change.candidate.number} of ${this.v(change.candidate.of)}`,
        this.v(change.behaviour),
        `${this.v(this.time(change.mergedAt))}`,
        change.commitUrl === undefined || change.commit === undefined ? `<span class="muted">${NOT_RECORDED}</span>` : this.linkOr({ label: change.commit, url: change.commitUrl }),
        change.issueUrl === undefined ? `<span class="muted">${NOT_RECORDED}</span>` : this.linkOr({ label: change.issue ?? "issue", url: change.issueUrl }),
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

  private tokens(): string {
    const lines = this.facts.sections.find(({ id }) => id === "tokens")?.lines ?? [];
    return `<ul>${lines.map((line) => `<li>${this.v((typeof line === "string" ? line : line.text).replace(/^[•◦]\s*/u, ""))}</li>`).join("")}</ul>`;
  }

  build(): string {
    const { needsYou, wentWell, followUps, runId } = this.facts;
    const needs = needsYou.empty ? this.list(needsYou, { word: "OK", css: "ok" }) : this.list(needsYou, { word: "ACT", css: "bad" });
    const hash = this.options.lastHash === undefined ? NOT_RECORDED : this.v(this.options.lastHash);
    const body = [
      this.header(),
      this.tiles(),
      `<section><h2>Needs you</h2>${needs}</section>`,
      this.timeline(),
      `<section><h2>What went wrong</h2>${this.wrong()}</section>`,
      `<section><h2>Every change</h2>${this.changes()}</section>`,
      `<section><h2>What went well</h2>${this.list(wentWell)}</section>`,
      `<section><h2>Sign-offs</h2>${this.signOffs()}</section>`,
      `<section><h2>Tokens and value</h2>${this.tokens()}</section>`,
      `<section><h2>Follow-ups</h2>${this.list(followUps)}</section>`,
      `<footer><p>Run <code>${this.v(runId)}</code>. Newest log hash when this page was written: <code>${hash}</code>.</p><p>Check the log chain with <code>${VERIFY}</code>. The same night in Markdown: <code>runs/${this.v(this.options.markdownFile)}</code>.</p></footer>`,
    ].join("\n");
    return [
      "<!doctype html>",
      '<html lang="en">',
      "<head>",
      '<meta charset="utf-8">',
      DASHBOARD_CSP,
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta name="referrer" content="no-referrer">',
      `<title>Night Crew: Morning Report ${this.v(runId)}</title>`,
      `<style>${CSS}</style>`,
      "</head>",
      "<body><main>",
      body,
      "</main></body>",
      "</html>",
      "",
    ].join("\n");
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

/** One self-contained page of the night, from the report's facts only. */
export const buildDashboard = (facts: ReportFacts, options: DashboardOptions): string => new Page(facts, options).build();
