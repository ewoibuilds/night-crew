import type { Mask } from "../runlog/mask.js";
import { MESSAGE_KINDS, ROUTES, routeOf, type MessageKind } from "./routes.js";

/** Slack's limit for the text of a section. */
export const MAX_SECTION_CHARS = 3_000;
const MAX_HEADER_CHARS = 150;

export interface SlackMessageText {
  readonly kind: MessageKind;
  readonly text: string;
  readonly runId: string;
  readonly time: string;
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

/** A header, a section and a context with the run id and the time. No buttons. Only the crew adds `<!here>`. */
export function buildBlocks({ kind, text, runId, time }: SlackMessageText, mask: Mask): string {
  const { title } = MESSAGE_KINDS[kind];
  const here = ROUTES[routeOf(kind)].here ? "<!here> " : "";
  const section = `${here}${safeSlackText(text, mask, MAX_SECTION_CHARS - here.length)}`;
  const context = safeSlackText(`run ${runId} at ${time}`, mask, MAX_SECTION_CHARS);
  return JSON.stringify({
    text: `${here}${safeSlackText(title, mask, MAX_HEADER_CHARS)}`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: [...hidePaths(mask(title))].slice(0, MAX_HEADER_CHARS).join("") } },
      { type: "section", text: { type: "mrkdwn", text: section } },
      { type: "context", elements: [{ type: "mrkdwn", text: context }] },
    ],
  });
}
