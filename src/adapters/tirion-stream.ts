import { isAbsolute, relative, resolve, sep } from "node:path";
import { createMask, type Mask } from "../runlog/mask.js";

/** The asks Tirion denied in one run, as short lines the crew built from its event stream. */
export interface DeniedAsks {
  /** At most `MAX_ASK_LINES`, in the order they were denied. */
  readonly lines: readonly string[];
  /** Every denial in the stream, shown or not. */
  readonly total: number;
}

export const ASKS_NOT_RECORDED = "the asks were not recorded";
export const MAX_ASK_LINES = 5;
export const MAX_ASK_CHARS = 80;

const OUTSIDE = "<outside>";
const NOT_RECORDED_CALL = "(the call was not recorded)";
const NO_TARGET = "(no command or path)";
/** The lines of the stream that hold the model's own text. They are the bulk of it, and that text is kept elsewhere. */
const DELTA_TYPES: ReadonlySet<string> = new Set(["text_delta", "reasoning_delta"]);
/** A delta line cut short by the output cap, which no longer parses. */
const DELTA_START = /^\{\s*"type"\s*:\s*"(?:text|reasoning)_delta"/u;
const TOOL_NAME = /^[\w.:-]{1,64}$/u;
/** One word of a command; the characters around it are kept as they were. */
const WORD = /[^\s'"();|&<>=`]+/gu;

interface WireEvent {
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
}

const fieldsOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function eventOf(line: string): WireEvent | undefined {
  if (!line.trimStart().startsWith("{")) return undefined;
  try {
    const fields = fieldsOf(JSON.parse(line));
    const data = fieldsOf(fields?.["data"]);
    return typeof fields?.["type"] === "string" && data !== undefined ? { type: fields["type"], data } : undefined;
  } catch {
    return undefined;
  }
}

const isInside = (path: string, worktree: string): boolean => path === worktree || path.startsWith(`${worktree}${sep}`);

/** A path that leaves the worktree is `<outside>`; an absolute path inside it is shown relative to it. */
function shownWord(word: string, worktree: string): string {
  if (word.startsWith("~")) return OUTSIDE;
  if (isAbsolute(word)) return isInside(resolve(word), worktree) ? relative(worktree, resolve(word)) || "." : OUTSIDE;
  if (word.split("/").includes("..")) return isInside(resolve(worktree, word), worktree) ? word : OUTSIDE;
  return word;
}

/** The command of a call, else the first path it names. */
function targetOf(args: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (args === undefined) return undefined;
  for (const name of ["command", "path", "file_path"]) {
    const value = args[name];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  const paths = args["sandbox_write_paths"];
  const [first] = Array.isArray(paths) ? paths : [];
  return typeof first === "string" ? first : undefined;
}

const isControl = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code < 0xa0);
};

/** Control characters become spaces, so a line cannot move the cursor or ring a bell in a terminal or a log. */
const withoutControls = (text: string): string => [...text].map((char) => (isControl(char) ? " " : char)).join("");

function cut(text: string): string {
  const chars = [...text];
  return chars.length <= MAX_ASK_CHARS ? text : `${chars.slice(0, MAX_ASK_CHARS).join("").trimEnd()}...`;
}

function askLine(tool: string, args: Readonly<Record<string, unknown>> | undefined, worktree: string, mask: Mask): string {
  const target = targetOf(args);
  if (target === undefined) return `${tool}: ${args === undefined ? NOT_RECORDED_CALL : NO_TARGET}`;
  const paths = target.replace(WORD, (word) => shownWord(word, worktree));
  const clean = mask(withoutControls(paths).replace(/\s+/gu, " ").trim());
  return `${tool}: ${cut(clean)}`;
}

/**
 * Reads Tirion's JSONL event stream for the asks it denied. Each `approval_denied` is matched with the latest earlier
 * `tool_call_started` of the same tool: the ids of the two can differ, so the order decides. Only the tool name and the
 * command or path are used, never Tirion's own reason text. Lines that are not events, such as the output cap's marker,
 * are skipped. Undefined when the stream holds no denial: nothing is guessed then.
 */
export function readDeniedAsks(stream: string, worktree: string, mask: Mask = createMask()): DeniedAsks | undefined {
  const root = resolve(worktree);
  const lastCall = new Map<string, Readonly<Record<string, unknown>> | undefined>();
  const lines: string[] = [];
  let total = 0;
  for (const line of stream.split("\n")) {
    const event = eventOf(line);
    if (event === undefined) continue;
    const { type, data } = event;
    if (type === "tool_call_started" && typeof data["name"] === "string") {
      lastCall.set(data["name"], fieldsOf(data["arguments"]) ?? {});
    } else if (type === "approval_denied") {
      total += 1;
      if (lines.length >= MAX_ASK_LINES) continue;
      const name = typeof data["tool_name"] === "string" ? data["tool_name"] : "";
      const tool = TOOL_NAME.test(name) ? name : "a tool";
      lines.push(askLine(tool, lastCall.get(name), root, mask));
    }
  }
  return total === 0 ? undefined : { lines, total };
}

/** The most characters of a `failed` message that the run log keeps. */
export const MAX_FAILED_CHARS = 200;

/**
 * The message of the last `failed` event in the stream, without control characters, masked, then cut. Empty when the
 * event has no message; undefined when the stream holds no `failed` event. It is Tirion's text: for the run log only.
 */
export function readFailedMessage(stream: string, mask: Mask = createMask()): string | undefined {
  let found: string | undefined;
  for (const line of stream.split("\n")) {
    const event = eventOf(line);
    if (event?.type !== "failed") continue;
    const message = event.data["message"];
    found = typeof message === "string" ? message : "";
  }
  if (found === undefined) return undefined;
  const clean = mask(withoutControls(found).replace(/\s+/gu, " ").trim());
  const chars = [...clean];
  return chars.length <= MAX_FAILED_CHARS ? clean : `${chars.slice(0, MAX_FAILED_CHARS).join("").trimEnd()}...`;
}

/** The asks in words for a reason or a finding: the lines, or that none were recorded. */
export function asksText(asks: DeniedAsks | undefined): string {
  if (asks === undefined) return ASKS_NOT_RECORDED;
  const more = asks.total > asks.lines.length ? `; and ${asks.total - asks.lines.length} more` : "";
  return `asked: ${asks.lines.join("; ")}${more}`;
}

/** The stream as it is kept on disk: every line but the text and reasoning deltas, unchanged. */
export function streamToKeep(stream: string): string {
  return stream
    .split("\n")
    .filter((line) => {
      const event = eventOf(line);
      return event === undefined ? !DELTA_START.test(line) : !DELTA_TYPES.has(event.type);
    })
    .join("\n");
}
