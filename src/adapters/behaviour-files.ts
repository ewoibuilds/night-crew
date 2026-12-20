import { isAbsolute, relative } from "node:path";

/** What one pytest run recorded per test id. A skipped test is in neither list. */
export interface TestOutcomes {
  readonly passed: readonly string[];
  readonly failed: readonly string[];
}

export interface JunitReport extends TestOutcomes {
  readonly skipped: readonly string[];
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/gu, (whole, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    return ENTITIES[name] ?? whole;
  });
}

const SPACE = /\s/u;
const OPEN_TAG = "<testcase";
const CLOSE_TAG = "</testcase>";

const isNameStart = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
const isWordChar = (code: number): boolean => isNameStart(code) || (code >= 48 && code <= 57);
const isNameChar = (code: number): boolean => isWordChar(code) || code === 46 || code === 45;

/** Strings in UTF-16 code unit order, the order `sort()` gives without a compare function. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : Number(a > b));

function skipSpaces(text: string, from: number): number {
  let at = from;
  while (at < text.length && SPACE.test(text.charAt(at))) at += 1;
  return at;
}

/**
 * The `name="value"` pairs of a tag, spaces allowed around `=`, values unescaped. One pass over the text: a name that
 * is not followed by `=` and a quoted value is passed over, and the scan goes on after it.
 */
function attributes(text: string): Map<string, string> {
  const found = new Map<string, string>();
  let at = 0;
  while (at < text.length) {
    if (!isNameStart(text.charCodeAt(at))) {
      at += 1;
      continue;
    }
    const nameStart = at;
    at += 1;
    while (at < text.length && isNameChar(text.charCodeAt(at))) at += 1;
    let cursor = skipSpaces(text, at);
    if (text.charAt(cursor) !== "=") continue;
    cursor = skipSpaces(text, cursor + 1);
    if (text.charAt(cursor) !== '"') continue;
    const close = text.indexOf('"', cursor + 1);
    if (close === -1) break;
    found.set(text.slice(nameStart, at), unescapeXml(text.slice(cursor + 1, close)));
    at = close + 1;
  }
  return found;
}

/** The next index of `needle` at or after a position that never goes back, each part of the text searched once. */
function forwardFinder(text: string, needle: string): (from: number) => number {
  let found = -2;
  return (from) => {
    if (found === -1 || found >= from) return found;
    found = text.indexOf(needle, from);
    return found;
  };
}

/**
 * Each `testcase` element of a report: its attribute text and, unless it closes itself, its body up to the first
 * `</testcase>`. An open tag without a closing tag is passed over. One pass over the report.
 */
function* testcases(xml: string): Generator<{ readonly attrs: string; readonly body: string }> {
  const nextTagEnd = forwardFinder(xml, ">");
  const nextClose = forwardFinder(xml, CLOSE_TAG);
  let from = 0;
  for (;;) {
    const start = xml.indexOf(OPEN_TAG, from);
    if (start === -1) return;
    from = start + 1;
    const attrsStart = start + OPEN_TAG.length;
    if (attrsStart < xml.length && isWordChar(xml.charCodeAt(attrsStart))) continue;
    const tagEnd = nextTagEnd(attrsStart);
    if (tagEnd === -1) return;
    if (tagEnd > attrsStart && xml.charAt(tagEnd - 1) === "/") {
      yield { attrs: xml.slice(attrsStart, tagEnd - 1), body: "" };
      from = tagEnd + 1;
      continue;
    }
    const close = nextClose(tagEnd + 1);
    if (close === -1) continue;
    yield { attrs: xml.slice(attrsStart, tagEnd), body: xml.slice(tagEnd + 1, close) };
    from = close + CLOSE_TAG.length;
  }
}

/**
 * The test ids of a pytest JUnit XML report, as `classname::name`, sorted. A test with a `failure` or `error` element
 * anywhere failed, also when another element of the same id passed (an error in teardown is a second element). A
 * report without a `testsuite` element is unreadable: undefined.
 */
export function readJunit(xml: string): JunitReport | undefined {
  if (!/<testsuites?\b/u.test(xml)) return undefined;
  const passed = new Set<string>();
  const failed = new Set<string>();
  const skipped = new Set<string>();
  for (const testcase of testcases(xml)) {
    const attrs = attributes(testcase.attrs);
    const name = attrs.get("name");
    if (name === undefined || name === "") return undefined;
    const className = attrs.get("classname") ?? "";
    const id = className === "" ? name : `${className}::${name}`;
    const body = testcase.body;
    if (/<(failure|error)\b/u.test(body)) failed.add(id);
    else if (/<skipped\b/u.test(body)) skipped.add(id);
    else passed.add(id);
  }
  for (const id of failed) {
    passed.delete(id);
    skipped.delete(id);
  }
  for (const id of passed) skipped.delete(id);
  return { passed: [...passed].sort(byCodeUnit), failed: [...failed].sort(byCodeUnit), skipped: [...skipped].sort(byCodeUnit) };
}

/**
 * The line numbers each file gained or changed in a unified diff, by its new path. A deleted file gains none. Paths
 * are the `b/` paths `git diff --dst-prefix=b/` writes.
 */
export function changedLines(patch: string): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>();
  let file: string | undefined;
  let next = 0;
  for (const text of patch.split("\n")) {
    if (text.startsWith("diff --git ")) {
      file = undefined;
      continue;
    }
    if (text.startsWith("+++ ")) {
      const path = text.slice(4).trim();
      file = path.startsWith("b/") ? path.slice(2) : undefined;
      continue;
    }
    if (text.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
    if (hunk !== null) {
      next = Number(hunk[1]);
      continue;
    }
    if (file === undefined || next === 0) continue;
    if (text.startsWith("+")) {
      const found = lines.get(file) ?? new Set<number>();
      found.add(next);
      lines.set(file, found);
      next += 1;
    } else if (text.startsWith(" ")) {
      next += 1;
    }
  }
  return lines;
}

/**
 * The executed lines of a coverage.py JSON report, by path relative to the worktree. A file outside the worktree is
 * left out. A report that does not have the expected shape is unreadable: undefined.
 */
export function executedLines(json: string, worktree: string): Map<string, Set<number>> | undefined {
  let report: unknown;
  try {
    report = JSON.parse(json);
  } catch {
    return undefined;
  }
  const files = (report as { files?: unknown } | null)?.files;
  if (files === null || typeof files !== "object" || Array.isArray(files)) return undefined;
  const found = new Map<string, Set<number>>();
  for (const [name, entry] of Object.entries(files as Record<string, unknown>)) {
    const executed = (entry as { executed_lines?: unknown } | null)?.executed_lines;
    if (!Array.isArray(executed) || !executed.every((line) => Number.isInteger(line))) return undefined;
    const path = isAbsolute(name) ? relative(worktree, name) : name;
    if (path.startsWith("..") || isAbsolute(path)) continue;
    found.set(path, new Set(executed as number[]));
  }
  return found;
}
