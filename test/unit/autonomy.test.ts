import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTONOMY,
  autonomyOfJob,
  autonomyReason,
  kindOf,
  LIBRARY_AUTOMERGE_MAX_LINES,
  pythonIsOlder,
  rulePolicy,
  TARGET_MIN_PYTHON,
  type AutonomyTable,
} from "../../src/config/autonomy.js";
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
  diffLines: null,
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

test("the rule table skips python:S6546 while the target is older than Python 3.10, and only then", () => {
  assert.equal(TARGET_MIN_PYTHON, "3.8");
  const [decision] = planJobs([{ ...JOB, rule: "python:S6546", file: "arrow/util.py" }], () => 0, { maxRisk: 3 }, AUTONOMY);
  assert.deepEqual([decision?.to, decision?.mode], ["SKIPPED", "skip"]);
  assert.equal(decision?.note, "python:S6546 is skipped by policy: its fix needs Python 3.10 syntax, and the target declares Python 3.8");
  const [later] = planJobs([{ ...JOB, rule: "python:S6546", file: "arrow/util.py" }], () => 0, { maxRisk: 3 }, AUTONOMY, rulePolicy("3.10"));
  assert.deepEqual([later?.to, later?.mode], ["ELIGIBLE", "automerge"]);
  assert.deepEqual([pythonIsOlder("3.8", "3.10"), pythonIsOlder("3.9", "3.10"), pythonIsOlder("3.10", "3.10"), pythonIsOlder("3.11", "3.10")], [true, true, false, false]);
});

test("the rule table skips python:S1192 in arrow/locales.py only, and makes python:S3776 in a library file pr-only", () => {
  const decisions = planJobs(
    [
      { ...JOB, key: "a", rule: "python:S1192", file: "arrow/locales.py" },
      { ...JOB, key: "b", rule: "python:S1192", file: "arrow/parser.py" },
      { ...JOB, key: "c", rule: "python:S3776", file: "arrow/parser.py" },
      { ...JOB, key: "d", rule: "python:S3776", file: "tests/test_parser.py" },
    ],
    () => 0,
    { maxRisk: 3 },
    AUTONOMY,
  );
  assert.deepEqual(
    decisions.map(({ key, to, note, kind, mode }) => [key, to, note, kind, mode]),
    [
      ["a", "SKIPPED", "python:S1192 is skipped by policy: sharing one string across unrelated languages is not a real fix", "library", "skip"],
      ["b", "ELIGIBLE", "risk 1", "library", "automerge"],
      ["c", "ELIGIBLE", "risk 1", "library", "pr-only"],
      ["d", "ELIGIBLE", "risk 1", "tests", "automerge"],
    ],
  );
  const pending = { ...JOB, rule: "python:S3776", file: "arrow/parser.py" };
  assert.equal(autonomyReason(pending, AUTONOMY), "python:S3776 is pr-only: a cognitive complexity change in the library needs a person's review");
});

test("a denied path still wins over the rule table, and a row never loosens the table", () => {
  const [denied] = planJobs([{ ...JOB, rule: "python:S3776", file: ".github/workflows/x.py" }], () => 0, { maxRisk: 3 }, AUTONOMY);
  assert.equal(denied?.note, ".github/workflows/x.py must never be changed by a job");
  const [skipped] = planJobs([{ ...JOB, rule: "python:S3776", file: "arrow/parser.py" }], () => 0, { maxRisk: 3 }, { ...AUTONOMY, library: "skip" });
  assert.deepEqual([skipped?.to, skipped?.note], ["SKIPPED", "library changes are skipped by policy"]);
});

test("a job planned before the rule table keeps its saved mode, and a library diff over 30 lines is pr-only at the merge", () => {
  const saved = { ...JOB, rule: "python:S3776", file: "arrow/parser.py", changeKind: "library", autonomyMode: "automerge" } as const;
  assert.deepEqual(autonomyOfJob(saved, AUTONOMY), { kind: "library", mode: "automerge" });
  assert.deepEqual(autonomyOfJob({ ...saved, changeKind: null, autonomyMode: null }, AUTONOMY), { kind: "library", mode: "pr-only" });
  assert.equal(LIBRARY_AUTOMERGE_MAX_LINES, 30);
  assert.deepEqual(autonomyOfJob({ ...saved, diffLines: 30 }, AUTONOMY), { kind: "library", mode: "automerge" });
  assert.deepEqual(autonomyOfJob({ ...saved, diffLines: 31 }, AUTONOMY), { kind: "library", mode: "pr-only" });
  assert.equal(autonomyReason({ ...saved, diffLines: 31 }, AUTONOMY), "a library diff of 31 changed lines is pr-only (the limit for a merge is 30)");
  const tests = { ...saved, file: "tests/test_parser.py", changeKind: "tests", diffLines: 90 } as const;
  assert.deepEqual(autonomyOfJob(tests, AUTONOMY), { kind: "tests", mode: "automerge" }, "only a library diff");
});

test("the policy comes before risk, so a skipped kind says so even when its risk is over the limit", () => {
  const [decision] = planJobs([{ ...JOB, file: "docs/a.md", severity: "BLOCKER" }], () => 0, { maxRisk: 3 }, { ...AUTONOMY, docs: "skip" });
  assert.equal(decision?.note, "docs changes are skipped by policy");
});
