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

/** Returns what is wrong with a diff. An empty list means it may go on to the tests. */
export function checkDiff({ files, patch }: WorktreeDiff, { allowedFile, maxDiffLines, mask }: GuardRules): string[] {
  const changed = patch.split("\n").filter((line) => /^[+-](?![+-]{2} )/.test(line));
  const added = changed.filter((line) => line.startsWith("+"));
  const problems = files.filter((file) => file !== allowedFile).map((file) => `${file} is outside the brief`);
  problems.push(...files.filter(isDeniedPath).map((file) => `${file} must never be changed by a job`));
  if (files.length === 0) problems.push("nothing was changed");
  if (changed.length > maxDiffLines) problems.push(`${changed.length} changed lines, and ${maxDiffLines} are allowed`);
  if (added.some((line) => SUPPRESSION.test(line))) problems.push("an issue was suppressed instead of fixed");
  if (added.some((line) => mask(line) !== line)) problems.push("an added line looks like it holds a secret");
  return problems;
}
