import { isAllowedLink, type LinkSettings } from "../domain/links.js";
import type { Mask } from "../runlog/mask.js";
import { escapeHtml, shortId, type Level } from "./html.js";
import { localTime } from "./local-time.js";
import type { ReportFacts, ReportList } from "./morning-report.js";
import { NOT_RECORDED, type NightTone, type ReportLink } from "./night-story.js";

export const HOUR = 3_600_000;

/** The night's status in the headline voice's fixed outcome words. */
export const TONE_CHIP: Readonly<Record<NightTone, { readonly level: Level; readonly word: string }>> = {
  clean: { level: "good", word: "clean" },
  rough: { level: "warning", word: "rough" },
  did_nothing: { level: "warning", word: "nothing merged" },
  recovered: { level: "warning", word: "crashed and recovered" },
  cut_short: { level: "serious", word: "cut short" },
  critical: { level: "critical", word: "critical" },
};

export interface DashboardOptions {
  readonly timeZone: string | undefined;
  readonly links: LinkSettings;
  readonly mask: Mask;
  /** The Markdown report beside it, below `runs/`. */
  readonly markdownFile: string;
  /** The hash of the newest log line when the page was written. */
  readonly lastHash?: string;
  /** The night's voice note, only when its file exists beside the page. */
  readonly voice?: VoiceOnPage;
}

/** The voice note's file name beside the page, and its transcript lines, already masked. */
export interface VoiceOnPage {
  readonly wav: string;
  readonly lines: readonly string[];
  /** The note's length, from its WAV header, when the header can be read. */
  readonly seconds?: number;
  /** The transcript's small print naming the engine, such as "voices made offline by Kokoro". */
  readonly credit?: string;
}

/** A chart's drawing width in SVG units. At its 720 px minimum, a 16-unit label is 12 px. */
export const W = 960;
export const LABEL = 16;

export const money = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
export const hours = (ms: number): string => `${(ms / HOUR).toFixed(1)} h`;
/** The width one label character takes, in viewBox units: a little over the average for the page's sans-serif face. */
export const CHAR = LABEL * 0.6;
/** The space kept between two labels on one line. */
export const LABEL_GAP = 8;

/** A label placed on one line: its centre, after it was moved inside the drawing. */
export interface PlacedLabel<T> {
  readonly item: T;
  readonly text: string;
  readonly at: number;
}

/**
 * Labels on one line, left to right, so none overlaps: each is moved inside `[left, right]`, and one that would come
 * closer than LABEL_GAP to the last kept one is left out (its mark's title still names it). The SVG scales as a whole,
 * so labels apart in viewBox units stay apart at every page width.
 */
export function placeLabels<T>(items: readonly { readonly item: T; readonly text: string; readonly x: number }[], left: number, right: number): PlacedLabel<T>[] {
  const placed: PlacedLabel<T>[] = [];
  let lastEnd = Number.NEGATIVE_INFINITY;
  for (const { item, text, x } of [...items].sort((a, b) => a.x - b.x)) {
    const width = text.length * CHAR;
    const start = Math.min(Math.max(x - width / 2, left), right - width);
    if (start < left || start < lastEnd + LABEL_GAP) continue;
    lastEnd = start + width;
    placed.push({ item, text, at: start + width / 2 });
  }
  return placed;
}

/** "8.0 h window, 1.2 h working": the window and the time on jobs apart, each from the run's own times. */
export const windowAndWorking = (windowMs: number | undefined, workedMs: number | undefined): string =>
  `${windowMs === undefined ? "window not recorded" : `${hours(windowMs)} window`}, ${workedMs === undefined ? "working not recorded" : `${hours(workedMs)} working`}`;
/** A coordinate with at most one decimal. */
export const n = (value: number): string => String(Math.round(value * 10) / 10);

/** A horizontal bar: square at its start, 4-unit rounded corners at the data end. */
export function barPath(x: number, y: number, width: number, height: number): string {
  const r = Math.max(0, Math.min(4, width / 2, height / 2));
  return `M${n(x)},${n(y)}H${n(x + width - r)}A${n(r)},${n(r)} 0 0 1 ${n(x + width)},${n(y + r)}V${n(y + height - r)}A${n(r)},${n(r)} 0 0 1 ${n(x + width - r)},${n(y + height)}H${n(x)}Z`;
}

/** A vertical bar standing on its base: 4-unit rounded corners at the top, the data end. */
export function vbarPath(x: number, y: number, width: number, height: number): string {
  const r = Math.max(0, Math.min(4, width / 2, height / 2));
  return `M${n(x)},${n(y + height)}V${n(y + r)}A${n(r)},${n(r)} 0 0 1 ${n(x + r)},${n(y)}H${n(x + width - r)}A${n(r)},${n(r)} 0 0 1 ${n(x + width)},${n(y + r)}V${n(y + height)}Z`;
}

/** The part of a page every chart shares: values masked then escaped, links checked. */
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

  /** A run id on one line: the short id shown, the full one in the title. */
  protected runIdCode(id: string): string {
    return `<code class="id" title="${this.v(id)}">${this.v(shortId(id))}</code>`;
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

  /** One part of a group, under its own heading. */
  protected section(title: string, body: string, status = ""): string {
    return `<section class="part"><h3>${title}${status}</h3>${body}</section>`;
  }

  /** A group of parts under a heading the navigation links to by `id`. */
  protected group(id: string, title: string, parts: readonly string[]): string {
    return `<section class="group" id="${escapeHtml(id)}"><h2>${escapeHtml(title)}</h2>${parts.join("")}</section>`;
  }

  /** Hour ticks in local time between `top` and `bottom`, a light grid, and the axis line. */
  protected axis(start: number, end: number, x: (ms: number) => number, top: number, bottom: number): string {
    const every = end - start > 12 * HOUR ? 2 * HOUR : HOUR;
    const ticks: string[] = [];
    const hours: { item: number; text: string; x: number }[] = [];
    for (let at = Math.ceil(start / every) * every; at <= end; at += every) {
      ticks.push(`<line x1="${n(x(at))}" y1="${top}" x2="${n(x(at))}" y2="${bottom}" stroke="var(--grid)"/>`);
      hours.push({ item: at, text: this.clock(at), x: x(at) });
    }
    // Every grid line stays; an hour label too close to the one before it is left out, and the end ones stay inside.
    for (const { text, at } of placeLabels(hours, 0, W)) {
      ticks.push(`<text class="axis" x="${n(at)}" y="${bottom + 22}" font-size="${LABEL}" text-anchor="middle">${text}</text>`);
    }
    return `${ticks.join("")}<line x1="${n(x(start))}" y1="${bottom}" x2="${n(x(end))}" y2="${bottom}" stroke="var(--line)"/>`;
  }
}
