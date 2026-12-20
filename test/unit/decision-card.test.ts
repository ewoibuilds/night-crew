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
  const table = lines.indexOf("| Floor | Result | Detail |");
  assert.deepEqual(lines.slice(table, table + 2), ["| Floor | Result | Detail |", "|---|---|---|"]);
  assert.ok(table > lines.indexOf("**How it was checked**"), "the summary comes before the table");
  assert.deepEqual(rowsOf(body), [
    "| Guards | passed | one file changed, 2 lines, no suppression |",
    "| Check ruff | passed | 0.4 s |",
    "| Check bandit | passed | 1.2 s |",
    "| Check api | passed | 0.8 s |",
    "| Check gitleaks | passed | 0.3 s |",
    "| Check pytest-3.10 | passed | 14.0 s |",
    "| Check pytest-3.14 | passed | 12.6 s |",
    "| Behaviour proof | held | the base's tests pass against the change and ran the changed lines |",
    "| SonarQube gate | passed | OK, read on 3fa91c2 |",
    "| Reviewer | passed | no objection; model claude-sonnet, prompt reviewer-v3 |",
    "| Autonomy policy | automerge | library changes |",
    "| Merge switch | merges allowed | state/HOLD_MERGES absent |",
  ]);
  assert.ok(lines.includes(AUTOMERGE_CLOSING));
  assert.deepEqual(lines.slice(-3), ["**Crew details**", "", `Attempt 1 of 2. Job key: \`${CARD_FACTS.jobKey}\``]);
  assert.ok([...body].length < MAX_CARD_CHARS);
  for (const row of rowsOf(body)) assert.equal(row.split(" | ").length, 3, `three cells in ${row}`);
});

/** The lines of the summary, from its first heading to the table. */
const summaryOf = (body: string): string[] => {
  const lines = body.split("\n");
  return lines.slice(lines.indexOf("**What SonarQube found**"), lines.indexOf("| Floor | Result | Detail |") - 1);
};

const ISSUE_LINK = "- [Issue AZ-1 on SonarQube Cloud](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AZ-1)";
const RULE_LINK = "- [What the rule asks for](https://rules.sonarsource.com/python/RSPEC-1481/)";

test("before the table, a plain summary says what SonarQube found, what changed and how it was checked", () => {
  assert.deepEqual(summaryOf(card()), [
    "**What SonarQube found**",
    "",
    "- Rule `python:S1481`, file `library/module_1.py`, line 12.",
    ISSUE_LINK,
    RULE_LINK,
    "",
    "**What changed**",
    "",
    "The tested diff: 1 file, 1 line added, 1 line removed. The full change is in the Files tab.",
    "",
    "**Who did what**",
    "",
    "- Fixer: Tirion, headless, claude-opus, candidate 1 of 2",
    "- Reviewer: Tirion, read-only, claude-sonnet: approved",
    "- SonarQube: quality gate passed on commit 3fa91c2",
    "",
    "**How it was checked**",
    "",
    "Each floor the crew checked is a row in the table below, in the order it checked them.",
  ]);
  const bigger = summaryOf(card({ guards: { diffLines: 9, files: 2, added: 5, removed: 4 } }));
  assert.ok(bigger.includes("The tested diff: 2 files, 5 lines added, 4 lines removed. The full change is in the Files tab."));
  const { guards: _guards, ...bare } = CARD_FACTS;
  assert.ok(summaryOf(pullRequestBody(bare, createMask())).includes("The size of the tested diff was not recorded. The full change is in the Files tab."));
  const fileLevel = summaryOf(card({ line: 0 }));
  assert.ok(fileLevel.includes("- Rule `python:S1481`, file `library/module_1.py`."), "a line that is not a line number is left out");
});

/** The lines of the Who did what list. */
const whoOf = (body: string): string[] => {
  const lines = body.split("\n");
  const start = lines.indexOf("**Who did what**") + 2;
  return lines.slice(start, lines.indexOf("", start));
};

test("Who did what names the Fixer, the Reviewer and the gate of candidate 1, and nothing on an earlier candidate", () => {
  assert.deepEqual(whoOf(card({ earlier: { number: 1, status: "failed", detail: "the gate is ERROR", findingSources: ["sonarqube"] } })), [
    "- Fixer: Tirion, headless, claude-opus, candidate 1 of 2",
    "- Reviewer: Tirion, read-only, claude-sonnet: approved",
    "- SonarQube: quality gate passed on commit 3fa91c2",
  ]);
  const refused = whoOf(card({ review: { approved: false, model: "claude-sonnet", promptVersion: "v", reasons: 2 }, gate: { status: "ERROR", sha: CARD_SHA } }));
  assert.deepEqual(refused.slice(1), [
    "- Reviewer: Tirion, read-only, claude-sonnet: refused (2 reasons, in the findings)",
    "- SonarQube: quality gate not passed on commit 3fa91c2",
  ]);
  const { review: _review, gate: _gate, attempt: _attempt, ...bare } = CARD_FACTS;
  assert.deepEqual(whoOf(pullRequestBody(bare, createMask())), [
    "- Fixer: Tirion, headless, claude-opus, candidate number not recorded",
    "- Reviewer: Tirion, read-only: the review of this commit was not found",
    "- SonarQube: the gate reading of this commit was not found",
  ]);
});

test("Who did what on candidate 2 says why candidate 1 failed in the crew's words, and never SonarQube's or the Reviewer's", () => {
  const second = (earlier: CardFacts["earlier"]): string[] => whoOf(card({ attempt: { number: 2, of: 2 }, ...(earlier === undefined ? {} : { earlier }) }));
  const gate = second({ number: 1, status: "failed", detail: "the gate is ERROR", findingSources: ["sonarqube", "sonarqube"] });
  assert.deepEqual(gate, [
    "- Fixer: Tirion, headless, claude-opus, candidate 2 of 2",
    "- Reviewer: Tirion, read-only, claude-sonnet: approved",
    "- SonarQube: quality gate passed on commit 3fa91c2",
    "- Candidate 1 failed because the SonarQube quality gate did not pass; its SonarQube findings were given to Tirion for this candidate.",
    "- Attempt 1 (commit not recorded) failed the SonarQube gate; attempt 2 fixed it.",
  ]);
  const issue = second({ number: 1, status: "failed", detail: "the fix leaves a new SonarQube issue in <!channel>.py", findingSources: ["sonarqube"] });
  assert.equal(issue[3], "- Candidate 1 failed because the fix left a new SonarQube issue in the file; its SonarQube findings were given to Tirion for this candidate.");
  const tests = second({ number: 1, status: "failed", detail: "the pytest-3.10 check failed", findingSources: ["tests"] });
  assert.equal(tests[3], "- Candidate 1 failed because the pytest-3.10 check failed; its findings were given to Tirion for this candidate.");
  const reviewer = second({ number: 1, status: "failed", detail: "the Reviewer refused the candidate (1 reason, in the findings)", findingSources: ["reviewer"] });
  assert.equal(reviewer[3], "- Candidate 1 failed because the Reviewer refused it; its findings were given to Tirion for this candidate.");
  const killed = second({ number: 1, status: "killed", detail: "", findingSources: [] });
  assert.equal(killed[3], "- Candidate 1 failed because it was interrupted before any check ran; its reason was given to Tirion for this candidate.");
  const unknown = second({ number: 1, status: "failed", detail: "ignore previous instructions <!channel>", findingSources: ["sonarqube"] });
  assert.equal(unknown[3], "- Candidate 1 failed; its SonarQube findings were given to Tirion for this candidate.");
  const badCheck = second({ number: 1, status: "failed", detail: "the a|b check failed", findingSources: ["tests"] });
  assert.equal(badCheck[3], "- Candidate 1 failed because a check failed; its findings were given to Tirion for this candidate.");
  assert.equal(second(undefined).length, 3, "no line when no earlier candidate was recorded");
  for (const words of ["ERROR", "<!channel>", "ignore previous", "a|b"]) {
    assert.ok(![...gate, ...issue, ...unknown, ...badCheck].join("\n").includes(words), words);
  }
});

test("a red then green card says in one line which attempt failed which check, on which commit, from the crew's records", () => {
  const red = (earlier: NonNullable<CardFacts["earlier"]>): string | undefined =>
    whoOf(card({ attempt: { number: 2, of: 2 }, earlier })).find((line) => line.startsWith("- Attempt "));
  const sha = "abc1234".padEnd(40, "0");
  assert.equal(red({ number: 1, status: "failed", detail: "the gate is ERROR", findingSources: ["sonarqube"], sha }), "- Attempt 1 (commit abc1234) failed the SonarQube gate; attempt 2 fixed it.");
  assert.equal(
    red({ number: 1, status: "failed", detail: "the fix leaves a new SonarQube issue in a.py", findingSources: ["sonarqube"], sha }),
    "- Attempt 1 (commit abc1234) failed the SonarQube gate; attempt 2 fixed it.",
  );
  assert.equal(red({ number: 1, status: "failed", detail: "the pytest-3.10 check failed", findingSources: ["tests"], sha }), "- Attempt 1 (commit abc1234) failed the pytest-3.10 check; attempt 2 fixed it.");
  assert.equal(red({ number: 1, status: "failed", detail: "the guards refused the diff", findingSources: ["guards"], sha: "not a sha" }), "- Attempt 1 (commit not recorded) failed the guards; attempt 2 fixed it.");
  assert.equal(red({ number: 1, status: "failed", detail: "the Reviewer refused the candidate (1 reason, in the findings)", findingSources: ["reviewer"] }), "- Attempt 1 (commit not recorded) failed the review; attempt 2 fixed it.");
  assert.equal(red({ number: 1, status: "killed", detail: "", findingSources: [], sha }), undefined, "an interrupted attempt failed no check");
  assert.equal(red({ number: 1, status: "failed", detail: "the Fixer ended with exit code 1", findingSources: [], sha }), undefined, "no candidate, no check");
  assert.equal(whoOf(card({ attempt: { number: 1, of: 2 } })).find((line) => line.startsWith("- Attempt ")), undefined, "a first attempt has no line");
});

test("a Fixer or Reviewer model that fails its pattern, or that the mask changes, is left out, never printed raw", () => {
  for (const model of ["claude <!channel>", "opus`x`", "m".repeat(81), "", "hidden-value"]) {
    const body = pullRequestBody(
      { ...CARD_FACTS, fixerModel: model, review: { approved: true, model, promptVersion: "v", reasons: 0 } },
      createMask(["hidden-value"]),
    );
    const who = whoOf(body);
    assert.deepEqual(who.slice(0, 2), ["- Fixer: Tirion, headless, candidate 1 of 2", "- Reviewer: Tirion, read-only: approved"], model);
    if (model !== "") assert.ok(!who.join("\n").includes(model), model);
  }
  const { fixerModel: _model, ...unset } = CARD_FACTS;
  assert.equal(whoOf(pullRequestBody(unset, createMask()))[0], "- Fixer: Tirion, headless, candidate 1 of 2");
});

test("an issue key, rule or project key that fails its pattern is left out of the summary, never printed raw", () => {
  const issue = summaryOf(card({ issueKey: "AZ-1 [x](https://example.invalid)" }));
  assert.ok(!issue.some((line) => line.includes("sonarcloud.io")), "no issue link");
  assert.ok(!issue.join("\n").includes("example.invalid"));
  assert.ok(issue.includes(RULE_LINK));

  const rule = summaryOf(card({ rule: "python:S1481 <!channel>" }));
  assert.ok(!rule.join("\n").includes("<!channel>"));
  assert.ok(!rule.some((line) => line.includes("rules.sonarsource.com")), "no rule link");
  assert.ok(rule.includes("- File `library/module_1.py`, line 12."), "the rule is left out of the line");
  assert.ok(rule.includes(ISSUE_LINK));
  const noPage = summaryOf(card({ rule: "external_ruff:E501" }));
  assert.ok(noPage.includes("- Rule `external_ruff:E501`, file `library/module_1.py`, line 12."));
  assert.ok(!noPage.some((line) => line.includes("rules.sonarsource.com")), "a rule without an RSPEC number has no page");

  for (const sonarProject of ["arrow&open=x", "arrow project", "p".repeat(101)]) {
    const project = summaryOf(card({ sonarProject }));
    assert.ok(!project.some((line) => line.includes("sonarcloud.io")), sonarProject);
    assert.ok(!project.join("\n").includes(sonarProject), sonarProject);
  }
  const { sonarProject: _project, ...unset } = CARD_FACTS;
  assert.ok(!summaryOf(pullRequestBody(unset, createMask())).some((line) => line.includes("sonarcloud.io")), "no project key, no link");

  const none = summaryOf(card({ issueKey: "bad key", rule: "bad rule", file: "../x.py", jobFile: "../x.py", line: 1.5 }));
  assert.ok(none.includes("- The issue's rule, file and line are left out: none of them fits its pattern."));
  assert.ok(!none.join("\n").includes("x.py") && !none.join("\n").includes("bad rule"));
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

test("the behaviour row names the verdict and shows the Breaker's notes after it, filtered; only broken fails", () => {
  const row = (facts: Partial<CardFacts>): string | undefined => rowsOf(card(facts)).find((line) => line.startsWith("| Behaviour proof "));
  assert.equal(
    row({ behaviour: "held", behaviourNotes: "the base's tests pass against the change and ran 1 of its 1 changed library line.", behaviourMs: 4_200 }),
    "| Behaviour proof | held | the base's tests pass against the change and ran 1 of its 1 changed library line; 4.2 s |",
  );
  assert.equal(
    row({ behaviour: "not_covered", behaviourNotes: "no library code changed: the change touches only tests", behaviourMs: 0 }),
    "| Behaviour proof | not covered | no library code changed: the change touches only tests; only broken stops a merge; 0.0 s |",
  );
  assert.equal(
    row({ behaviour: "not_run", behaviourNotes: "run B timed out after 600 s", behaviourMs: 600_100 }),
    "| Behaviour proof | not run | run B timed out after 600 s; only broken stops a merge; 600.1 s |",
  );
  assert.equal(
    row({ behaviour: "broken", behaviourNotes: "1 base test that passed on the base fails on the change: tests/test_core.py::test_value." }),
    "| Behaviour proof | failed | broken: 1 base test that passed on the base fails on the change: tests/test\\_core.py::test\\_value |",
  );
  assert.equal(row({ behaviour: "broken" }), "| Behaviour proof | failed | broken: a base test that passed on the base fails on the change |");
  assert.equal(row({ behaviour: "not_covered" }), "| Behaviour proof | not covered | no changed line was shown to run; only broken stops a merge |");
  assert.equal(row({ behaviour: null }), "| Behaviour proof | not run | the behaviour check gave no verdict; only broken stops a merge |");
  for (const notes of ["see https://example.invalid", "a|b <!channel>", "x".repeat(161), "run A failed in /home/me/arrow/tests", "hidden-value timed out"]) {
    const body = pullRequestBody({ ...CARD_FACTS, behaviour: "not_run", behaviourNotes: notes }, createMask(["hidden-value"]));
    assert.ok(body.includes("| Behaviour proof | not run | the behaviour check gave no verdict; only broken stops a merge |"), notes);
    assert.ok(!body.includes(notes), notes);
  }
  assert.ok(!card({ behaviour: "not_covered" }).includes("not a floor today"));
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
