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

function attributes(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of text.matchAll(/([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/gu)) found.set(match[1] ?? "", unescapeXml(match[2] ?? ""));
  return found;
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
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gu)) {
    const attrs = attributes(match[1] ?? "");
    const name = attrs.get("name");
    if (name === undefined || name === "") return undefined;
    const className = attrs.get("classname") ?? "";
    const id = className === "" ? name : `${className}::${name}`;
    const body = match[2] ?? "";
    if (/<(failure|error)\b/u.test(body)) failed.add(id);
    else if (/<skipped\b/u.test(body)) skipped.add(id);
    else passed.add(id);
  }
  for (const id of failed) {
    passed.delete(id);
    skipped.delete(id);
  }
  for (const id of passed) skipped.delete(id);
  return { passed: [...passed].sort(), failed: [...failed].sort(), skipped: [...skipped].sort() };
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
