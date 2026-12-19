import type { WorktreeDiff } from "../adapters/types.js";
import type { Mask } from "../runlog/mask.js";

const DENIED_FOLDERS = [".github/", ".gitlab/", ".circleci/", ".githooks/", "ci/", "secrets/"];
const DENIED_FILES =
  /(^|\/)(sonar-project\.properties|\.sonarcloud\.properties|\.gitlab-ci\.yml|\.pre-commit-config\.yaml|\.env[^/]*|setup\.(py|cfg)|pyproject\.toml|tox\.ini|conftest\.py|Dockerfile)$/;
const SUPPRESSION = /\bNOSONAR\b|#\s*noqa\b|#\s*type:\s*ignore\b|#\s*pylint:\s*disable\b/i;

/** Files no job may change: CI, gate settings, build settings and secrets. */
export function isDeniedPath(file: string): boolean {
  const unsafe = file === "" || file.startsWith("/") || file.includes("\\") || file.split("/").includes("..");
  return unsafe || DENIED_FOLDERS.some((folder) => file.startsWith(folder)) || DENIED_FILES.test(file);
}

export interface GuardRules {
  readonly allowedFile: string;
  readonly maxDiffLines: number;
  readonly mask: Mask;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

interface ChangedLines {
  readonly changed: string[];
  readonly readable: boolean;
}

interface HunkLeft {
  readonly old: number;
  readonly new: number;
}

/** What is left of a hunk after one of its lines, or undefined when the line does not fit the hunk. */
function afterHunkLine(line: string, left: HunkLeft): HunkLeft | undefined {
  const used = { "+": [0, 1], "-": [1, 0], " ": [1, 1] }[line.slice(0, 1)];
  if (line.startsWith("\\")) return left;
  if (used === undefined) return undefined;
  const after = { old: left.old - (used[0] ?? 0), new: left.new - (used[1] ?? 0) };
  return after.old < 0 || after.new < 0 ? undefined : after;
}

/**
 * Finds the changed lines by their place in the diff. Inside a hunk, whose length its header gives, every line that starts
 * with + or - is content, also one that looks like a file header. Outside a hunk, only a --- line followed directly by a
 * +++ line is a file header, and any other + or - line counts as content, so a strange diff is checked more, never less.
 */
function changedLines(patch: string): ChangedLines {
  const lines = patch === "" ? [] : patch.split("\n");
  const changed: string[] = [];
  let readable = true;
  let left: HunkLeft = { old: 0, new: 0 };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const hunk = HUNK.exec(line);
    if (left.old > 0 || left.new > 0) {
      if (line.startsWith("+") || line.startsWith("-")) changed.push(line);
      const after = afterHunkLine(line, left);
      if (after === undefined) readable = false;
      left = after ?? { old: 0, new: 0 };
    } else if (hunk !== null) {
      left = { old: Number(hunk[1] ?? "1"), new: Number(hunk[2] ?? "1") };
    } else if (line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ") === true) {
      index += 1;
    } else if (line.startsWith("@@")) {
      readable = false;
    } else if (line.startsWith("+") || line.startsWith("-")) {
      changed.push(line);
    }
  }
  if (left.old > 0 || left.new > 0) readable = false;
  return { changed, readable };
}

/** The changed lines of a diff, as the guards count them. */
export const changedLineCount = (patch: string): number => changedLines(patch).changed.length;

/** The added and the removed lines of a diff, counted as the guards count changed lines. */
export function addedAndRemoved(patch: string): { readonly added: number; readonly removed: number } {
  const { changed } = changedLines(patch);
  const added = changed.filter((line) => line.startsWith("+")).length;
  return { added, removed: changed.length - added };
}

/** Returns what is wrong with a diff. An empty list means it may go on to the tests. */
export function checkDiff({ files, patch }: WorktreeDiff, { allowedFile, maxDiffLines, mask }: GuardRules): string[] {
  const { changed, readable } = changedLines(patch);
  const added = changed.filter((line) => line.startsWith("+"));
  const problems = files.filter((file) => file !== allowedFile).map((file) => `${file} is outside the brief`);
  if (!readable) problems.push("the diff cannot be read");
  problems.push(...files.filter(isDeniedPath).map((file) => `${file} must never be changed by a job`));
  if (files.length === 0) problems.push("nothing was changed");
  if (changed.length > maxDiffLines) problems.push(`${changed.length} changed lines, and ${maxDiffLines} are allowed`);
  if (added.some((line) => SUPPRESSION.test(line))) problems.push("an issue was suppressed instead of fixed");
  if (added.some((line) => mask(line) !== line)) problems.push("an added line looks like it holds a secret");
  return problems;
}
