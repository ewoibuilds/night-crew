import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  AUTOMERGE_CLOSING,
  MAX_CARD_CHARS,
  minimalCard,
  pullRequestBody,
  SWITCH_CLOSING,
  type CardFacts,
} from "../../src/domain/decision-card.js";
import { attemptSteps } from "../../src/omega/card-facts.js";
import { createMask } from "../../src/runlog/mask.js";
import { CARD_FACTS, CARD_SHA } from "../support/card.js";
import { tempFolder } from "../support/files.js";

const card = (facts: Partial<CardFacts> = {}): string => pullRequestBody({ ...CARD_FACTS, ...facts }, createMask());

const rowsOf = (body: string): string[] => body.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| Floor "));

test("a card with every floor passed has every row in the order the crew checked them, and the automerge closing line", (t) => {
  const body = card();
  t.diagnostic(`Sample decision card:\n${body}`);
  const lines = body.split("\n");
  assert.equal(lines[0], "Fixes SonarQube issue AZ-1 (python:S1481) in `library/module_1.py`.");
  assert.deepEqual(lines.slice(2, 4), ["| Floor | Result | Detail |", "|---|---|---|"]);
  assert.deepEqual(rowsOf(body), [
    "| Guards | passed | one file changed, 2 lines, no suppression |",
    "| Check ruff | passed | 0.4 s |",
    "| Check bandit | passed | 1.2 s |",
    "| Check api | passed | 0.8 s |",
    "| Check gitleaks | passed | 0.3 s |",
    "| Check pytest-3.10 | passed | 14.0 s |",
    "| Check pytest-3.14 | passed | 12.6 s |",
    "| Behaviour proof | held | the same inputs gave the same results |",
    "| SonarQube gate | passed | OK, read on 3fa91c2 |",
    "| Reviewer | passed | no objection; model claude-sonnet, prompt reviewer-v3 |",
    "| Autonomy policy | automerge | library changes |",
    "| Merge switch | merges allowed | state/HOLD_MERGES absent |",
  ]);
  assert.ok(lines.includes(AUTOMERGE_CLOSING));
  assert.equal(lines.at(-1), `Attempt 1 of 2. Job key: \`${CARD_FACTS.jobKey}\``);
  assert.ok([...body].length < MAX_CARD_CHARS);
  for (const row of rowsOf(body)) assert.equal(row.split(" | ").length, 3, `three cells in ${row}`);
});

test("the closing line holds for a person by policy or by the switch, and the switch row says which", () => {
  const prOnly = card({ kind: "other", mode: "pr-only" });
  assert.ok(prOnly.split("\n").includes("Held for a person by policy: other changes are pr-only."));
  assert.match(prOnly, /\n\| Autonomy policy \| pr-only \| other changes \|\n/);
  assert.ok(!prOnly.includes(AUTOMERGE_CLOSING));
  const held = card({ holdMerges: true });
  assert.ok(held.split("\n").includes(SWITCH_CLOSING));
  assert.match(held, /\n\| Merge switch \| merges held \| state\/HOLD_MERGES present \|\n/);
  assert.match(card(), /\n\| Merge switch \| merges allowed \| state\/HOLD_MERGES absent \|\n/);
});

test("a rule key, issue key or file that fails its pattern is replaced by the job id, never printed raw", () => {
  const jobId = CARD_FACTS.jobKey;
  for (const [facts, raw] of [
    [{ rule: "python:S1481 <!channel>" }, "<!channel>"],
    [{ rule: "x".repeat(41) }, "x".repeat(41)],
    [{ issueKey: "AZ-1 [link](https://example.invalid)" }, "example.invalid"],
    [{ file: "library/`rm`.py", jobFile: "library/`rm`.py" }, "rm`"],
    [{ file: "../etc/passwd", jobFile: "../etc/passwd" }, "passwd"],
    [{ file: "library/other.py" }, "other.py"],
  ] as const) {
    const [first = ""] = card(facts).split("\n");
    assert.ok(first.includes(jobId), first);
    assert.ok(!first.includes(raw), first);
  }
});

test("a fact the crew did not record reads not recorded, and the card is still built", () => {
  const { guards: _guards, checks: _checks, gate: _gate, review: _review, attempt: _attempt, ...bare } = CARD_FACTS;
  const body = pullRequestBody(bare, createMask());
  assert.deepEqual(rowsOf(body).slice(0, 2), [
    "| Guards | not recorded | the verify facts of this attempt were not found |",
    "| Checks | not recorded | the verify facts of this attempt were not found |",
  ]);
  assert.match(body, /\n\| SonarQube gate \| not recorded \| the gate reading of this commit was not found \|\n/);
  assert.match(body, /\n\| Reviewer \| not recorded \| the review of this commit was not found \|\n/);
  assert.match(body, /\nAttempt not recorded\. Job key: /);
  assert.match(card({ checks: [{ name: "ruff", ms: undefined }] }), /\n\| Check ruff \| passed \| time not recorded \|\n/);
});

test("a gate reading of another commit counts as not recorded, and the gate row names the commit it was read on", () => {
  const other = "0".repeat(40);
  assert.match(card({ gate: { status: "OK", sha: other } }), /\n\| SonarQube gate \| not recorded \|/);
  assert.match(card(), new RegExp(`\\| SonarQube gate \\| passed \\| OK, read on ${CARD_SHA.slice(0, 7)} \\|`));
});

test("values are masked and escaped, so no recorded value can shape the card, mention anyone or break the table", () => {
  const mask = createMask(["hidden-value"]);
  const review = { approved: true, model: "m|x <!channel> hidden-value", promptVersion: "`v`", reasons: 0 };
  const body = pullRequestBody({ ...CARD_FACTS, review, checks: [{ name: "a|b", ms: 1 }] }, mask);
  assert.ok(!body.includes("hidden-value"));
  assert.ok(!body.includes("<!channel>"));
  for (const row of rowsOf(body)) assert.equal(row.replaceAll("\\|", "").split(" | ").length, 3, row);
  assert.match(body, /\n\| Check 1 \| passed \|/, "a check name that fails its pattern is named by its place");
});

test("a card over its limit falls back to the first line, a note and the footer", () => {
  const checks = Array.from({ length: 200 }, (_, index) => ({ name: `check-${index}`, ms: index }));
  const body = card({ checks, review: { approved: true, model: "m".repeat(500), promptVersion: "p".repeat(500), reasons: 0 } });
  assert.ok([...body].length <= MAX_CARD_CHARS);
  const minimal = minimalCard(CARD_FACTS, createMask());
  assert.match(minimal, /The facts of this decision were not recorded\./);
  assert.ok(minimal.includes(AUTOMERGE_CLOSING));
});

const logLine = (runId: string, jobId: string, step: string, data: Record<string, string | number>, result = `${step}: passed`): string =>
  JSON.stringify({ time: "2026-12-19T01:00:00.000Z", mono_ms: 1, run_id: runId, job_id: jobId, agent: "verifier", event: "step.done", result, data: { step, ...data }, prev_hash: "x" });

test("the facts of an attempt are found in every hour file of every start, and lines of other attempts and jobs are left out", (t) => {
  const root = tempFolder(t, "runs");
  const write = (file: string, lines: readonly string[]): void => {
    mkdirSync(join(root, file.slice(0, 10)), { recursive: true });
    writeFileSync(join(root, file), `${lines.join("\n")}\n`);
  };
  write("2026-12-18/23.jsonl", [
    logLine("run-1", "job", "verify", { attempt_id: "a1", checks: "ruff,pytest", check_ms: "400,1000", diff_lines: 2 }),
    logLine("run-1", "job", "verify", { attempt_id: "a0", checks: "old", check_ms: "1" }),
    logLine("run-1", "other", "verify", { attempt_id: "a1", checks: "other", check_ms: "1" }),
  ]);
  write("2026-12-19/00.jsonl", [
    logLine("run-2", "job", "gate", { attempt_id: "a1", gate_status: "OK", sha: CARD_SHA }),
    logLine("run-2", "job", "gate", { attempt_id: "a1", gate_status: "ERROR", sha: CARD_SHA }, "gate: parked"),
    "{ not a whole line",
  ]);
  const steps = attemptSteps(root, "job", "a1");
  assert.deepEqual([...steps.keys()], ["verify", "gate"]);
  assert.equal(steps.get("verify")?.["checks"], "ruff,pytest");
  assert.equal(steps.get("gate")?.["gate_status"], "OK", "only a step that passed counts");
  assert.deepEqual([...attemptSteps(join(root, "missing"), "job", "a1").keys()], []);
});
