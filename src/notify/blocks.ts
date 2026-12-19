import type { Mask } from "../runlog/mask.js";
import { MESSAGE_KINDS, ROUTES, routeOf, type MessageKind } from "./routes.js";

/** Slack's limits, enforced here and never trusted to Slack. */
export const MAX_SECTION_CHARS = 3_000;
export const MAX_FIELD_CHARS = 2_000;
export const MAX_FIELDS = 10;
export const MAX_HEADER_CHARS = 150;
export const MAX_BLOCKS = 50;
export const MAX_ATTACHMENT_BLOCKS = 20;

/** Room left in each section for the crew's own `<!here> `. */
const SECTION_ROOM = MAX_SECTION_CHARS - 10;
const MAX_FACT_CHARS = 300;
const HERE = "<!here> ";

export type Severity = "critical" | "warning" | "ok" | "info";

/** Slack's own palette. */
export const PALETTE: Readonly<Record<Severity, { readonly color: string; readonly emoji: string }>> = {
  critical: { color: "#E01E5A", emoji: ":rotating_light:" },
  warning: { color: "#ECB22E", emoji: ":warning:" },
  ok: { color: "#2EB67D", emoji: ":white_check_mark:" },
  info: { color: "#36C5F0", emoji: ":information_source:" },
};

/** A line. `emoji` and `bold` are the crew's own words; `text` and a plain string are values, masked and escaped. */
export type Line =
  | string
  | {
      readonly emoji?: string;
      readonly bold?: string;
      readonly text: string;
      /** Links the crew built from checked values. Each must pass `slackLink`, or it is left out. */
      readonly links?: readonly { readonly label: string; readonly url: string }[];
    };

/** The only links a message may carry: https to the fork on GitHub, SonarQube Cloud or the rules site. */
const SLACK_LINK_URL = /^https:\/\/(?:github\.com|sonarcloud\.io|rules\.sonarsource\.com)\/[A-Za-z0-9._~/?=&%:-]*$/u;

/**
 * A link in Slack's form `<url|label>`, or nothing. The URL must fit the pattern and be left alone by the mask; `&` in it
 * is escaped as Slack asks. The label is escaped like any value and loses `|`, so it cannot end the link early.
 */
export function slackLink({ label, url }: { readonly label: string; readonly url: string }, mask: Mask): string {
  if (!SLACK_LINK_URL.test(url) || mask(url) !== url) return "";
  const text = escapeSlack(hidePaths(mask(label))).replaceAll("|", "").replace(/\s+/gu, " ").slice(0, 80);
  return text.trim() === "" ? "" : `<${url.replaceAll("&", "&amp;")}|${text}>`;
}

/** Which lines may go when a message is too long. A lower rank goes first; `start` drops the oldest lines. */
export interface CutRule {
  readonly rank: number;
  readonly from: "start" | "end";
}

/**
 * - `lines`: a bold heading in the crew's words, then a list. A part without a cut rule is never cut to fit.
 * - `fields`: two columns of key figures. The labels are crew words, the values are values.
 * - `fix`: a prepared fix, when the crew has one.
 */
export type Part =
  | { readonly type: "lines"; readonly heading?: string; readonly lines: readonly Line[]; readonly cut?: CutRule }
  | { readonly type: "fields"; readonly heading?: string; readonly fields: readonly { readonly label: string; readonly value: string }[] }
  | { readonly type: "fix"; readonly lines: readonly string[] };

export interface SlackContent {
  readonly severity: Severity;
  /** The crew's title, when it is not the kind's own. */
  readonly title?: string;
  /** The key fact for the one line a phone shows. */
  readonly fact: string;
  readonly parts: readonly Part[];
  /** Where the whole text is, said when the message had to be cut. */
  readonly cutNote?: string;
}

export interface SlackMessage {
  readonly kind: MessageKind;
  readonly content: SlackContent;
  readonly runId: string;
  readonly time: string;
}

interface Block {
  readonly type: string;
  readonly [field: string]: unknown;
}

/** Absolute and home paths of this machine. A URL's path is left alone. */
const LOCAL_PATH = /(?<![\w.:/~-])(?:~|\/)(?:[\w.@+-]+\/)+[\w.@+-]*/gu;

export const hidePaths = (text: string): string => text.replace(LOCAL_PATH, "[path]");

/** Slack reads `&`, `<` and `>` as markup, so data written with them can never mention or link anyone. */
export const escapeSlack = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Masks, hides paths, escapes, then cuts to a number of characters. */
export function safeSlackText(text: string, mask: Mask, maxChars: number): string {
  const safe = escapeSlack(hidePaths(mask(text)));
  const chars = [...safe];
  if (chars.length <= maxChars) return safe;
  const ending = " [cut]";
  // Never end inside an escape such as `&amp;`.
  return `${chars.slice(0, maxChars - ending.length).join("").replace(/&[a-z]{0,3}$/u, "")}${ending}`;
}

const charCount = (text: string): number => [...text].length;

const mrkdwn = (text: string): { type: "mrkdwn"; text: string } => ({ type: "mrkdwn", text });

/** Renders parts with the crew's mrkdwn around safe values. */
class Renderer {
  /** A line is rendered once, however often the cut packs it again. */
  private readonly rendered = new Map<Line, string>();

  constructor(private readonly mask: Mask) {}

  safe(text: string, maxChars: number): string {
    return safeSlackText(text, this.mask, maxChars);
  }

  /** Crew words in bold. A `*` of their own would end the bold, so there is none. */
  bold(words: string): string {
    return `*${this.safe(words, SECTION_ROOM).replaceAll("*", "")}*`;
  }

  line(line: Line): string {
    const known = this.rendered.get(line);
    if (known !== undefined) return known;
    const text = this.render(line);
    this.rendered.set(line, text);
    return text;
  }

  private render(line: Line): string {
    if (typeof line === "string") return this.safe(line, SECTION_ROOM);
    const emoji = line.emoji === undefined ? "" : `${this.safe(line.emoji, 40)} `;
    const bold = line.bold === undefined ? "" : `${this.bold(line.bold)}  `;
    const links = (line.links ?? []).map((link) => slackLink(link, this.mask)).filter((link) => link !== "");
    const linked = links.length === 0 ? "" : ` ${links.join(" ")}`;
    return `${emoji}${bold}${this.safe(line.text, SECTION_ROOM - charCount(emoji) - charCount(bold) - charCount(linked))}${linked}`;
  }

  /** Whole lines only, packed into as few sections as fit. */
  sections(lines: readonly string[]): Block[] {
    const texts: string[] = [];
    let current = "";
    for (const line of lines) {
      if (current !== "" && charCount(current) + 1 + charCount(line) > SECTION_ROOM) {
        texts.push(current);
        current = line;
      } else {
        current = current === "" ? line : `${current}\n${line}`;
      }
    }
    if (current !== "") texts.push(current);
    return texts.map((text) => ({ type: "section", text: mrkdwn(text) }));
  }

  fields(heading: string | undefined, fields: readonly { readonly label: string; readonly value: string }[]): Block[] {
    const rendered = fields.map(({ label, value }) => {
      const name = this.bold(label);
      return mrkdwn(`${name}\n${this.safe(value, MAX_FIELD_CHARS - charCount(name) - 1)}`);
    });
    const blocks: Block[] = [];
    for (let start = 0; start < rendered.length; start += MAX_FIELDS) {
      const text = start === 0 && heading !== undefined ? { text: mrkdwn(this.bold(heading)) } : {};
      blocks.push({ type: "section", ...text, fields: rendered.slice(start, start + MAX_FIELDS) });
    }
    return blocks;
  }

  part(part: Part, dropped: number): Block[] {
    if (part.type === "fields") return this.fields(part.heading, part.fields);
    if (part.type === "fix") return this.sections([this.bold("Prepared fix:"), ...part.lines.map((line) => this.line(line))]);
    const heading = part.heading === undefined ? [] : [this.bold(part.heading)];
    const more = part.cut?.from === "start" ? "older" : "more";
    const cut = dropped === 0 ? [] : [this.safe(`${dropped} ${more} ${dropped === 1 ? "line is" : "lines are"} not shown [cut]`, SECTION_ROOM)];
    return this.sections([...heading, ...part.lines.map((line) => this.line(line)), ...cut]);
  }
}

interface Shown {
  readonly part: Part;
  readonly dropped: number;
}

const rankOf = (part: Part): number => (part.type === "lines" ? (part.cut?.rank ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY);

/**
 * The body: the parts with dividers between them. Lines go, lowest cut rank first, until it fits; then the dividers go,
 * so a part that is never cut stays; then the hard limit wins.
 */
function body(content: SlackContent, render: Renderer, budget: number): Block[] {
  const shown: Shown[] = content.parts.map((part) => ({ part, dropped: 0 }));
  const note: Block[] = [{ type: "divider" }, { type: "section", text: mrkdwn(render.safe(content.cutNote ?? "Cut to fit Slack: the full text is in the run log in runs/.", SECTION_ROOM)) }];
  for (;;) {
    const blocks = shown.flatMap(({ part, dropped }, index) => [...(index === 0 ? [] : [{ type: "divider" }]), ...render.part(part, dropped)]);
    const all = shown.some(({ dropped }) => dropped > 0) ? [...blocks, ...note] : blocks;
    if (all.length <= budget) return all;
    const next = shown
      .filter(({ part }) => part.type === "lines" && part.cut !== undefined && part.lines.length > 0)
      .sort((a, b) => rankOf(a.part) - rankOf(b.part))[0];
    if (next === undefined || next.part.type !== "lines") {
      const bare = blocks.filter(({ type }) => type !== "divider");
      return [...bare.slice(0, budget - note.length), ...note];
    }
    const lines = next.part.cut?.from === "start" ? next.part.lines.slice(1) : next.part.lines.slice(0, -1);
    shown[shown.indexOf(next)] = { part: { ...next.part, lines }, dropped: next.dropped + 1 };
  }
}

/** `2026-12-18 16:30:19 UTC`, or the text as it came when it is no time. */
function utc(time: string): string {
  const ms = Date.parse(time);
  return Number.isNaN(ms) ? time : `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * Three layers: the fallback `text` for a phone, a header, and the body in an attachment with the severity's colour,
 * closed by the run id and the time. No buttons, and no mention but the crew's own `<!here>` on the critical route.
 * A preview goes to the report route, so it never says `<!here>`.
 */
export function buildBlocks({ kind, content, runId, time }: SlackMessage, mask: Mask, options: { readonly preview?: boolean } = {}): string {
  const render = new Renderer(mask);
  const { color, emoji } = PALETTE[content.severity];
  const title = content.title ?? MESSAGE_KINDS[kind].title;
  const here = ROUTES[routeOf(kind)].here && options.preview !== true ? HERE : "";
  const preview = options.preview === true ? "PREVIEW " : "";
  const header = [...hidePaths(mask(`${emoji} ${preview}${title}`))].slice(0, MAX_HEADER_CHARS).join("");
  const context = { type: "context", elements: [mrkdwn(render.safe(`run ${runId} at ${utc(time)}`, SECTION_ROOM))] };
  // One block is the header, one the context.
  const blocks = body(content, render, Math.min(MAX_ATTACHMENT_BLOCKS - 1, MAX_BLOCKS - 2));
  const first = blocks.findIndex(({ type }) => type === "section");
  const withHere = blocks.map((block, index) => {
    if (here === "" || index !== first) return block;
    const text = (block["text"] as { text: string } | undefined)?.text;
    return { ...block, text: mrkdwn(text === undefined ? here.trim() : `${here}${text}`) };
  });
  return JSON.stringify({
    text: `${here}${render.safe(`${emoji} ${preview}${title}: ${content.fact}`, MAX_FACT_CHARS)}`,
    blocks: [{ type: "header", text: { type: "plain_text", text: header, emoji: true } }],
    attachments: [{ color, blocks: [...withHere, context] }],
  });
}
