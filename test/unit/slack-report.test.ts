import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBlocks, PALETTE } from "../../src/notify/blocks.js";
import { reportContent } from "../../src/notify/messages.js";
import { reportFacts } from "../../src/report/morning-report.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { createMask } from "../../src/runlog/mask.js";
import { blocksOf, type Received } from "../fakes/slack-server.js";

const line = (time: string, event: string, result: string, data: LogLine["data"] = {}, critical = false, job: string | null = null): LogLine => ({
  time: `2026-12-18T${time}:00.000Z`,
  mono_ms: 0,
  run_id: "2026-12-18T16-30-19Z",
  job_id: job,
  agent: "supervisor",
  event,
  result,
  data,
  prev_hash: "",
  ...(critical ? { critical: true } : {}),
});

const FILE = "2026-12-18/morning-report-2026-12-18T16-30-19Z.md";

function message(events: readonly LogLine[], reason: string): Received["body"] {
  const content = reportContent(reportFacts(events, "Africa/Nairobi"), reason, FILE);
  return JSON.parse(buildBlocks({ kind: "morning_report", content, runId: "2026-12-18T16-30-19Z", time: "2026-12-18T18:00:00.000Z" }, createMask())) as Received["body"];
}

/** Each line of every section, in order. */
const linesOf = (body: Received["body"]): string[] => blocksOf({ body }).flatMap(({ text }) => (text?.text ?? "").split("\n"));

const WORKFLOWS = [".github/workflows/continuous_integration.yml", ".github/workflows/release.yml"];
const RULES = ["githubactions:S8541", "githubactions:S8544", "githubactions:S7637"];

/** The night of 18 Dec: 14 jobs skipped on two protected workflow files, a restart, and a fatal stop. */
function night18Dec(): LogLine[] {
  const skipped = Array.from({ length: 14 }, (_, index) => {
    const file = WORKFLOWS[index % 2] ?? "";
    const data = { state: "SKIPPED", file, rule: RULES[index % 3] ?? "", note: `${file} must never be changed by a job` };
    return line("16:31", "job.state", "SKIPPED", data, false, `job-${index}`);
  });
  const cause = "GitHub refused NIGHTCREW_GITHUB_TOKEN (permission_fail in tests/test_util.py)";
  return [
    line("16:30", "crew.start", "new run", { max_jobs: 5, max_fixer_runs: 12 }),
    line("16:30", "sonar.count", "40 open", { when: "before", open: 40, round: 1 }),
    ...skipped,
    line("16:40", "job.state", "PARKED(permission_denied)", { state: "PARKED", file: "tests/test_util.py", rule: "python:S1481", note: "the Fixer asked twice" }, true, "job-20"),
    line("17:00", "crew.start", "continued run", { max_jobs: 5, max_fixer_runs: 12, stopped_at: "2026-12-18T16:39:00.000Z", crashed: false }),
    line("17:00", "crew.resumed", "", { step: "review", number: 9, of: 15, round: 2, stopped_at: "2026-12-18T16:39:00.000Z", crashed: false }),
    line("17:20", "crew.incident", "unexpected error", { incident: "2026-12-18/incident-172000-1.json", note: cause }, true),
    line("17:20", "crew.stop", "fatal", { note: `${cause}\nat push`, exit: 4 }, true),
  ];
}

test("the report message is built from the log's facts: no Markdown heading and no Markdown escape", () => {
  const body = message(night18Dec(), "fatal");
  const json = JSON.stringify(body);
  assert.ok(!linesOf(body).some((text) => text.startsWith("#")), "no Markdown heading");
  assert.ok(!json.includes("\\\\_") && !json.includes("\\\\["), "no Markdown backslash");
  assert.ok(json.includes("tests/test_util.py") && json.includes("permission_fail"));
  const headings = linesOf(body).filter((text) => /^\*[^*]+\*$/u.test(text));
  assert.deepEqual(headings, [
    "*At a glance*",
    "*Needs you*",
    "*What went wrong*",
    "*Done*",
    "*What went well*",
    "*Night health*",
    "*Tokens and value*",
    "*SonarQube before and after*",
    "*Follow-ups*",
  ]);
});

test("a Done line in Slack names the candidate and the update with retest", () => {
  const job = (id: string, time: string, step: string, data: LogLine["data"]): LogLine => line(time, "step.done", `${step}: passed`, { step, ...data }, false, id);
  const where = { file: "arrow/util.py", rule: "python:S1481" };
  const events = [
    line("16:30", "crew.start", "new run", { max_jobs: 5, max_fixer_runs: 12 }),
    job("A", "16:31", "begin_attempt", { candidate: 1, candidates: 2 }),
    job("A", "16:32", "decide", { candidate: 1, candidate_failed: "the Reviewer refused the candidate" }),
    job("A", "16:33", "begin_attempt", { candidate: 2, candidates: 2 }),
    job("A", "16:34", "merge", { tested_sha: "b", merged_sha: "c", updated: true, updates: 1 }),
    line("16:34", "job.state", "MERGED", { ...where, state: "MERGED", pr: 4 }, false, "A"),
    line("17:00", "crew.stop", "window_closed"),
  ];
  const lines = linesOf(message(events, "window_closed"));
  const done = lines.find((text) => text.includes("merged in pull request 4")) ?? "";
  assert.match(done, /; candidate 2 of 2; candidate 1 failed because the Reviewer refused the candidate; updated to the latest main and retested\. Attempt 1 \(commit not recorded\) failed the review; attempt 2 fixed it\.$/u, lines.join("\n"));
});

test("the At a glance fields come first, with figures from the log", () => {
  const body = message(night18Dec(), "fatal");
  const [glance] = body.attachments?.[0]?.blocks ?? [];
  assert.deepEqual(
    glance?.fields?.map(({ text }) => text),
    [
      "*SonarQube open before*\n40",
      "*SonarQube open after*\nnot read",
      "*Fixes merged*\n0",
      "*Pull requests merged*\n0",
      "*Held for a person*\n0",
      "*Jobs parked*\n1",
      "*Critical items*\n2",
      "*Run time*\n50 min",
      "*Cost*\nnot recorded",
    ],
  );
});

test("14 SKIPPED lines on two workflow files are one line with the count, the files and the rules, left alone on purpose and not a failure", () => {
  const lines = linesOf(message(night18Dec(), "fatal"));
  const wrong = lines.slice(lines.indexOf("*What went wrong*"), lines.indexOf("*Done*"));
  assert.ok(wrong.includes("• python:S1481 in tests/test_util.py parked: the Fixer asked twice"), wrong.join("\n"));
  assert.ok(!wrong.some((text) => /skipped|SKIPPED|PARKED/u.test(text)), wrong.join("\n"));
  assert.ok(
    lines.includes(`• Left alone on purpose: 14 jobs skipped by policy or over the limits, in 2 files (${WORKFLOWS.join(", ")}), rules githubactions:S8541, S8544, S7637.`),
    lines.join("\n"),
  );
});

test("only a window_closed stop is the Morning Report; any other is a stop report named by its reason", () => {
  const events = night18Dec();
  assert.equal(message(events, "fatal").blocks[0]?.text?.text, ":rotating_light: Ewoibuilds Night Crew stop report: fatal");
  assert.equal(message(events, "operator_stop").blocks[0]?.text?.text, ":rotating_light: Ewoibuilds Night Crew stop report: operator_stop");
  assert.equal(message(events, "not a reason").blocks[0]?.text?.text, ":rotating_light: Ewoibuilds Night Crew stop report");
  // Skipped jobs were never tried, so they alone do not make the night a warning.
  const calm = events.filter(({ critical }) => critical !== true);
  assert.equal(message(calm, "window_closed").blocks[0]?.text?.text, ":white_check_mark: Ewoibuilds Night Crew: Morning Report");
  assert.equal(
    message(calm, "window_closed").text,
    ":white_check_mark: Ewoibuilds Night Crew: Morning Report: Cut short: the log ends at 20:00 EAT with no recorded stop; before that the crew merged 0 fixes, and the after count was not read, no job was parked, and nothing is urgent, but something needs a look.",
    "the headline is the fact line",
  );
  assert.equal(message(calm, "window_closed").attachments?.[0]?.color, "#2EB67D");
  const parked = line("16:50", "job.state", "PARKED(conflict)", { state: "PARKED", file: "library/a.py", rule: "python:S1", note: "conflict" }, false, "job-30");
  const warning = message([...calm, parked], "window_closed");
  assert.match(warning.text, /^:warning: Ewoibuilds Night Crew: Morning Report: Cut short: .*1 job was parked/u);
  assert.equal(warning.attachments?.[0]?.color, "#ECB22E");
});

test("an incident and the stop it caused are one critical item naming both events, and Needs you leads with the critical items, oldest first", () => {
  const lines = linesOf(message(night18Dec(), "fatal"));
  const from = lines.indexOf("*Needs you*");
  assert.equal(lines.slice(0, from).filter((text) => /^\*[^*]+\*$/u.test(text)).join(), "*At a glance*", "Needs you is the first part after At a glance");
  const needs = lines.slice(from + 1, lines.indexOf("*What went wrong*")).filter((text) => text !== "");
  assert.deepEqual(needs, [
    "• Critical: A job was stopped: python:S1481 in tests/test_util.py, parked: the Fixer asked twice",
    "• Critical: The crew hit an unexpected error, then the crew stopped with fatal at 20:20 EAT: GitHub refused NIGHTCREW_GITHUB_TOKEN (permission_fail in tests/test_util.py)",
  ]);
});

test("held jobs are in Needs you, grouped by reason, in the info colour", () => {
  const held = (job: string, by: string, kind: string, pr: number): LogLine =>
    line("16:40", "job.state", `HELD_FOR_PERSON(${by})`, { state: "HELD_FOR_PERSON", file: `x/${job}`, rule: "python:S1", held: by, kind, pr }, false, job);
  const events = [
    line("16:30", "crew.start", "new run", { max_jobs: 5, max_fixer_runs: 12 }),
    held("A", "policy", "other", 4),
    held("B", "policy", "other", 5),
    held("C", "switch", "library", 6),
    line("17:00", "crew.stop", "window_closed"),
  ];
  const body = message(events, "window_closed");
  const lines = linesOf(body);
  const from = lines.indexOf("*Needs you*");
  assert.deepEqual(lines.slice(from + 1, lines.indexOf("*What went wrong*")).filter((text) => text !== ""), [
    "• Held for a person, by policy, other changes are pr-only: pull requests 4, 5",
    "• Held for a person, merges were switched off (state/HOLD_MERGES): pull request 6",
  ]);
  assert.ok(lines.includes("Merges held: 1 (switch on)"), lines.join("\n"));
  assert.equal(body.attachments?.[0]?.color, PALETTE.info.color);
  assert.match(body.text, /^:information_source: Ewoibuilds Night Crew: Morning Report: Nothing merged tonight; the main reason: 3 pull requests were held for a person, and 2 things need you\.$/u);
  // A parked job still makes the night a warning.
  const parked = line("16:50", "job.state", "PARKED(conflict)", { state: "PARKED", file: "library/a.py", rule: "python:S1", note: "conflict" }, false, "P");
  assert.equal(message([...events, parked], "window_closed").attachments?.[0]?.color, "#ECB22E");
});

test("the 18 Dec replay keeps Night health whole when Parked is long", () => {
  const events = night18Dec();
  const many = Array.from({ length: 400 }, (_, index) =>
    line("16:35", "job.state", "PARKED(conflict)", { state: "PARKED", file: `library/m_${index}.py`, rule: `python:S${index}`, note: `conflict number ${index} ${"z".repeat(120)}` }, false, `p-${index}`),
  );
  const body = message([...events.slice(0, 2), ...many, ...events.slice(2)], "fatal");
  const lines = linesOf(body);
  assert.ok(lines.includes("• stopped at 19:39 EAT, picked up at 20:00 EAT from step 9 of 15 (review) in round 2"), lines.join("\n"));
  assert.ok(lines.some((text) => /^\d+ older lines are not shown \[cut\]$/u.test(text)));
  assert.ok(lines.includes(`Cut to fit Slack: the full report is in runs/${FILE}.`));
  assert.ok((body.attachments?.[0]?.blocks.length ?? 99) <= 20);
});
