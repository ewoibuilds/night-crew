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
import { mkdirSync } from "node:fs";
import { stateFiles } from "../../src/crew.js";
import { jobKey } from "../../src/domain/job-key.js";
import { planJobs } from "../../src/domain/plan-jobs.js";
import type { IssueFacts, Job } from "../../src/store/jobs.js";
import { CrewStore } from "../../src/store/store.js";
import { sha256 } from "../../src/util/hash.js";
import { TestNight } from "../support/night.js";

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
  assert.equal(TARGET_MIN_PYTHON, "3.10");
  const [decision] = planJobs([{ ...JOB, rule: "python:S6546", file: "arrow/util.py" }], () => 0, { maxRisk: 3 }, AUTONOMY, rulePolicy("3.8"));
  assert.deepEqual([decision?.to, decision?.mode], ["SKIPPED", "skip"]);
  assert.equal(decision?.note, "python:S6546 is skipped by policy: its fix needs Python 3.10 syntax, and the target declares Python 3.8");
  const [later] = planJobs([{ ...JOB, rule: "python:S6546", file: "arrow/util.py" }], () => 0, { maxRisk: 3 }, AUTONOMY, rulePolicy("3.10"));
  assert.deepEqual([later?.to, later?.mode], ["ELIGIBLE", "automerge"]);
  const [now] = planJobs([{ ...JOB, rule: "python:S6546", file: "arrow/util.py" }], () => 0, { maxRisk: 3 }, AUTONOMY);
  assert.deepEqual([now?.to, now?.mode], ["ELIGIBLE", "automerge"]);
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

/** The Planner's decision and the hold reason for one job of `rule` in `file`, with the default tables. */
const decided = (rule: string, file: string) => {
  const [decision] = planJobs([{ ...JOB, rule, file }], () => 0, { maxRisk: 3 }, AUTONOMY);
  return [decision?.to, decision?.kind, decision?.mode, autonomyReason({ ...JOB, rule, file }, AUTONOMY)];
};

test("the rule table makes python:S1135 (a TODO note) pr-only in every kind of file", () => {
  const why = "python:S1135 is pr-only: a TODO note names work a person must decide on";
  assert.deepEqual(decided("python:S1135", "arrow/parser.py"), ["ELIGIBLE", "library", "pr-only", why]);
  assert.deepEqual(decided("python:S1135", "tests/test_parser.py"), ["ELIGIBLE", "tests", "pr-only", why]);
  assert.deepEqual(decided("python:S1135", "docs/conf.py"), ["ELIGIBLE", "docs", "pr-only", why]);
});

test("the rule table makes python:S1134 (a FIXME note) pr-only in every kind of file", () => {
  const why = "python:S1134 is pr-only: a FIXME note names work a person must decide on";
  assert.deepEqual(decided("python:S1134", "arrow/parser.py"), ["ELIGIBLE", "library", "pr-only", why]);
  assert.deepEqual(decided("python:S1134", "tests/test_parser.py"), ["ELIGIBLE", "tests", "pr-only", why]);
});

test("the rule table makes python:S5843 (a complex regular expression) pr-only in a library file only", () => {
  assert.deepEqual(decided("python:S5843", "arrow/parser.py"), [
    "ELIGIBLE",
    "library",
    "pr-only",
    "python:S5843 is pr-only: a complex regular expression change in the library needs a person's review",
  ]);
  assert.deepEqual(decided("python:S5843", "tests/test_parser.py").slice(0, 3), ["ELIGIBLE", "tests", "automerge"]);
});

test("the rule table makes python:S125 (commented-out code) pr-only in a library file only", () => {
  assert.deepEqual(decided("python:S125", "arrow/parser.py"), [
    "ELIGIBLE",
    "library",
    "pr-only",
    "python:S125 is pr-only: removing commented-out code in the library may remove documentation",
  ]);
  assert.deepEqual(decided("python:S125", "tests/test_parser.py").slice(0, 3), ["ELIGIBLE", "tests", "automerge"]);
});

test("a target on Python 3.10 has no row for python:S6546, so it gets the mode of its kind", () => {
  assert.equal(rulePolicy("3.10").some(({ rule }) => rule === "python:S6546"), false);
  assert.deepEqual(decided("python:S6546", "arrow/parser.py").slice(0, 3), ["ELIGIBLE", "library", "automerge"]);
  assert.deepEqual(decided("python:S6546", "tests/test_parser.py").slice(0, 3), ["ELIGIBLE", "tests", "automerge"]);
  assert.deepEqual(decided("python:S6546", "Makefile").slice(0, 3), ["ELIGIBLE", "other", "pr-only"]);
});

test("the new rows keep every earlier row, and none of them loosens a table that skips", () => {
  const rows = rulePolicy("3.8").map(({ rule, file, kind, mode }) => [rule, file ?? kind ?? "every file", mode]);
  assert.deepEqual(rows, [
    ["python:S6546", "every file", "skip"],
    ["python:S1192", "arrow/locales.py", "skip"],
    ["python:S3776", "library", "pr-only"],
    ["python:S1135", "every file", "pr-only"],
    ["python:S1134", "every file", "pr-only"],
    ["python:S5843", "library", "pr-only"],
    ["python:S125", "library", "pr-only"],
  ]);
  const skipAll: AutonomyTable = { tests: "skip", docs: "skip", library: "skip", other: "skip" };
  for (const rule of ["python:S1135", "python:S1134", "python:S5843", "python:S125"]) {
    const [decision] = planJobs([{ ...JOB, rule, file: "arrow/parser.py" }], () => 0, { maxRisk: 3 }, skipAll);
    assert.deepEqual([decision?.to, decision?.mode], ["SKIPPED", "skip"], rule);
  }
});

test("a denied path still wins over the rule table, and a row never loosens the table", () => {
  const [denied] = planJobs([{ ...JOB, rule: "python:S3776", file: ".github/workflows/x.py" }], () => 0, { maxRisk: 3 }, AUTONOMY);
  assert.equal(denied?.note, ".github/workflows/x.py must never be changed by a job");
  const [skipped] = planJobs([{ ...JOB, rule: "python:S3776", file: "arrow/parser.py" }], () => 0, { maxRisk: 3 }, { ...AUTONOMY, library: "skip" });
  assert.deepEqual([skipped?.to, skipped?.note], ["SKIPPED", "library changes are skipped by policy"]);
});

test("a saved mode never loosens the rule table: the stricter of the saved mode and the table's mode now applies", () => {
  const saved = { ...JOB, file: "arrow/util.py", changeKind: "library", autonomyMode: "automerge" } as const;
  const s6546 = { ...saved, rule: "python:S6546" };
  assert.deepEqual(autonomyOfJob(s6546, AUTONOMY), { kind: "library", mode: "automerge" });
  const s1192 = { ...saved, rule: "python:S1192", file: "arrow/locales.py" };
  assert.deepEqual(autonomyOfJob(s1192, AUTONOMY), { kind: "library", mode: "skip" });
  assert.equal(autonomyReason(s1192, AUTONOMY), "python:S1192 is skipped by policy: sharing one string across unrelated languages is not a real fix");
  const s3776 = { ...saved, rule: "python:S3776", file: "arrow/parser.py" };
  assert.deepEqual(autonomyOfJob(s3776, AUTONOMY), { kind: "library", mode: "pr-only" });
  assert.equal(autonomyReason(s3776, AUTONOMY), "python:S3776 is pr-only: a cognitive complexity change in the library needs a person's review");
  assert.deepEqual(autonomyOfJob({ ...s3776, changeKind: null, autonomyMode: null }, AUTONOMY), { kind: "library", mode: "pr-only" });
});

test("a saved mode stricter than the table stays when the table allows a merge", () => {
  const held = { ...JOB, rule: "python:S1481", file: "arrow/parser.py", changeKind: "library", autonomyMode: "pr-only" } as const;
  assert.deepEqual(autonomyOfJob(held, AUTONOMY), { kind: "library", mode: "pr-only" });
  assert.deepEqual(autonomyOfJob(held, ALL_AUTOMERGE), { kind: "library", mode: "pr-only" });
  assert.equal(autonomyReason(held, AUTONOMY), "library changes are pr-only");
});

test("a library diff over 30 lines is pr-only at the merge", () => {
  const saved = { ...JOB, rule: "python:S1481", file: "arrow/parser.py", changeKind: "library", autonomyMode: "automerge" } as const;
  assert.deepEqual(autonomyOfJob(saved, AUTONOMY), { kind: "library", mode: "automerge" });
  assert.equal(LIBRARY_AUTOMERGE_MAX_LINES, 30);
  assert.deepEqual(autonomyOfJob({ ...saved, diffLines: 30 }, AUTONOMY), { kind: "library", mode: "automerge" });
  assert.deepEqual(autonomyOfJob({ ...saved, diffLines: 31 }, AUTONOMY), { kind: "library", mode: "pr-only" });
  assert.equal(autonomyReason({ ...saved, diffLines: 31 }, AUTONOMY), "a library diff of 31 changed lines is pr-only (the limit for a merge is 30)");
  const tests = { ...saved, file: "tests/test_parser.py", changeKind: "tests", diffLines: 90 } as const;
  assert.deepEqual(autonomyOfJob(tests, AUTONOMY), { kind: "tests", mode: "automerge" }, "only a library diff");
});

test("a PLANNED python:S1192 job in arrow/locales.py saved automerge is skipped before any Fixer run, with the Planner's words", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const facts: IssueFacts = {
    issueKey: "AZ-9",
    rule: "python:S1192",
    severity: "MINOR",
    file: "arrow/locales.py",
    line: 1,
    message: "Use the union type.",
    fileHash: sha256("original"),
  };
  const key = jobKey(facts);
  mkdirSync(night.folders.state, { recursive: true });
  const store = CrewStore.open(stateFiles(night.folders.state).database);
  try {
    store.transaction(() => {
      store.jobs.insert(key, facts, "scout", "2026-12-17T00:12:00.000Z");
      const details = { planNote: "risk 1", changeKind: "library", autonomyMode: "automerge" } as const;
      store.jobs.apply({ jobKey: key, generation: 1, to: "PLANNED", actor: "planner", reason: "risk 1", at: "2026-12-17T00:12:00.000Z", details });
    });
  } finally {
    store.close();
  }
  assert.equal(await night.run(), "window_closed");
  const note = "python:S1192 is skipped by policy: sharing one string across unrelated languages is not a real fix";
  const job = night.withStore((saved) => saved.jobs.require(key));
  assert.deepEqual([job.state, job.planNote, job.autonomyMode], ["SKIPPED", note, "skip"]);
  assert.deepEqual(night.jobs().find(({ issue }) => issue === "AZ-9"), { issue: "AZ-9", state: "SKIPPED", park: null, attempts: 0 });
  assert.deepEqual(night.world.calls("fixer").filter(({ subject }) => subject.startsWith("AZ-9 ")), [], "no Fixer run");
  assert.ok(night.world.calls("fixer").length > 0, "the other job still runs");
  const skipped = night.events("job.state").find(({ data }) => data?.["issue"] === "AZ-9" && data["state"] === "SKIPPED");
  assert.deepEqual([skipped?.data?.["from"], skipped?.data?.["note"]], ["PLANNED", note]);
});

test("the policy comes before risk, so a skipped kind says so even when its risk is over the limit", () => {
  const [decision] = planJobs([{ ...JOB, file: "docs/a.md", severity: "BLOCKER" }], () => 0, { maxRisk: 3 }, { ...AUTONOMY, docs: "skip" });
  assert.equal(decision?.note, "docs changes are skipped by policy");
});
