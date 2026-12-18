import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTONOMY, kindOf, type AutonomyTable } from "../../src/config/autonomy.js";
import { planJobs } from "../../src/domain/plan-jobs.js";
import type { Job } from "../../src/store/jobs.js";

const JOB = {
  key: "key",
  issueKey: "AZ-1",
  rule: "python:S1481",
  severity: "MINOR",
  file: "library/core.py",
  line: 3,
  message: "Remove it.",
  fileHash: "hash",
  state: "DISCOVERED",
  generation: 1,
  rank: 0,
  planNote: "",
  parkReason: null,
  attemptId: null,
  baseSha: null,
  candidateSha: null,
  fingerprint: null,
  prNumber: null,
  crashes: 0,
  plannedRun: null,
  plannedRound: null,
  behaviour: null,
  checksSince: null,
  changeKind: null,
  autonomyMode: null,
  heldBy: null,
} as const satisfies Job;

const ALL_AUTOMERGE: AutonomyTable = { tests: "automerge", docs: "automerge", library: "automerge", other: "automerge" };

const plan = (files: readonly string[], autonomy?: AutonomyTable) =>
  planJobs(
    files.map((file, index) => ({ ...JOB, key: `job-${index}`, file })),
    () => 0,
    { maxRisk: 3 },
    autonomy,
  );

test("the kind of a change comes from the path of its file", () => {
  const kinds: readonly (readonly [string, string])[] = [
    ["tests/test_arrow.py", "tests"],
    ["tests/helpers.py", "tests"],
    ["arrow/tests/data.json", "tests"],
    ["arrow/test_parser.py", "tests"],
    ["arrow/parser.py", "library"],
    ["arrow/test_parser.txt", "other"],
    ["docs/index.rst", "docs"],
    ["docs/conf.py", "docs"],
    ["README.md", "docs"],
    ["guide/usage.rst", "docs"],
    ["setup.cfg", "other"],
    [".github/workflows/x.yml", "other"],
    ["Makefile", "other"],
    ["mytests/x.py", "library"],
  ];
  for (const [file, kind] of kinds) assert.equal(kindOf(file), kind, file);
});

test("the default table merges tests, docs and library changes and holds every other change for a person", () => {
  assert.deepEqual(AUTONOMY, { tests: "automerge", docs: "automerge", library: "automerge", other: "pr-only" });
});

test("a denied path is skipped whatever the table says, also when every kind may merge", () => {
  for (const autonomy of [AUTONOMY, ALL_AUTOMERGE]) {
    const decisions = plan([".github/workflows/x.yml", "setup.cfg", "tests/conftest.py"], autonomy);
    assert.deepEqual(decisions.map(({ to }) => to), ["SKIPPED", "SKIPPED", "SKIPPED"]);
    for (const { note } of decisions) assert.match(note, /must never be changed by a job/);
  }
  assert.equal(kindOf("setup.cfg"), "other");
});

test("a kind of change the table skips is skipped with the policy as its reason, and every decision carries kind and mode", () => {
  const autonomy: AutonomyTable = { ...AUTONOMY, docs: "skip" };
  const decisions = plan(["docs/index.rst", "arrow/parser.py", "Makefile"], autonomy);
  assert.deepEqual(
    decisions.map(({ to, note, kind, mode }) => [to, note, kind, mode]),
    [
      ["SKIPPED", "docs changes are skipped by policy", "docs", "skip"],
      ["ELIGIBLE", "risk 1", "library", "automerge"],
      ["ELIGIBLE", "risk 1", "other", "pr-only"],
    ],
  );
});

test("the policy comes before risk, so a skipped kind says so even when its risk is over the limit", () => {
  const [decision] = planJobs([{ ...JOB, file: "docs/a.md", severity: "BLOCKER" }], () => 0, { maxRisk: 3 }, { ...AUTONOMY, docs: "skip" });
  assert.equal(decision?.note, "docs changes are skipped by policy");
});
