import assert from "node:assert/strict";
import { test } from "node:test";
import { modelRefusedNote } from "../../src/omega/model-outage.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { cleanNight, NightLog, S1481 } from "../support/night-logs.js";
import { assertReportsAgree } from "../support/report-agreement.js";

const START = "2026-12-18T21:00:00.000Z";

/** A night with one merge, what `middle` adds, and the window's close. */
function night(runId: string, middle: (log: NightLog) => void, stop = "window_closed"): LogLine[] {
  const log = new NightLog(runId, START);
  log.add(0, "supervisor", "crew.start", "new run");
  log.add(1, "scout", "sonar.count", "30 open", { when: "before", open: 30, round: 1 });
  log.job(10, "A", S1481("arrow/a.py"), { kind: "merged", pr: 11 });
  middle(log);
  log.add(470, "scout", "sonar.count", "29 open", { when: "after", open: 29 });
  log.add(480, "supervisor", "crew.stop", stop, stop === "window_closed" ? {} : { note: "the crew restarts from the last checkpoint" });
  return log.lines;
}

const needsText = (lines: readonly LogLine[]): string[] => assertReportsAgree(lines, true).facts.needsYou.items.map(({ text }) => text);

test("a calm night: every view says nothing needs you", () => {
  const { facts, comicEnd, voiceClosing } = assertReportsAgree(cleanNight(), false);
  assert.match(facts.headline, /nothing needs you urgently\.$/u);
  assert.match(comicEnd, /Nothing needs you\. Go get coffee\.$/u);
  assert.equal(voiceClosing, "Nothing needs you this morning. Go get a coffee.");
});

test("a critical issue not fixed needs you in every view", () => {
  const lines = night("night-critical", (log) => log.job(60, "C", { rule: "python:S1481", file: "arrow/core.py", severity: "CRITICAL" }, { kind: "parked" }));
  assert.deepEqual(needsText(lines), ["Critical: A CRITICAL issue was not fixed: python:S1481 in arrow/core.py, parked because every candidate failed"]);
});

test("a model_refused park needs you, named in plain words", () => {
  const lines = night("night-refused", (log) => {
    const where = S1481("library/module_1.py");
    log.add(50, "fixer", "model.unavailable", "the model is not reachable", { since: log.at(50), file: where.file, rule: where.rule }, "R", true);
    log.add(60, "supervisor", "model.reachable", "the model is reachable", { since: log.at(50), until: log.at(60) });
    log.state(61, "fixer", "R", where, "PARKED", { park: "model_refused", note: modelRefusedNote("Fixer", 2) });
  });
  const [item, ...rest] = needsText(lines);
  assert.deepEqual(rest, []);
  assert.equal(item, "Needs a person: python:S1481 in library/module_1.py parked because the Fixer could not reach the model for this job twice in a row");
});

test("an outage that did not end needs you, in the crew's words", () => {
  const lines = night("night-outage", (log) => log.add(100, "fixer", "model.unavailable", "the model is not reachable", { since: log.at(100), file: "arrow/b.py", rule: "python:S1481" }, "B", true));
  assert.deepEqual(needsText(lines), ["The model could not be reached for an unused local variable in arrow/b.py at 22:40 UTC, and the log shows no recovery since: check the crew's Claude sign-in."]);
});

test("a stalled job that did not move again needs you, and the stall is told in plain words", () => {
  const lines = night(
    "night-stalled",
    (log) => {
      log.state(100, "supervisor", "S", S1481("arrow/s.py"), "LEASED", { from: "PLANNED" });
      log.add(141, "sentinel", "job.stalled", "S has not moved for 41 min at review", { step: "review", minutes: 41, file: "arrow/s.py", rule: "python:S1481" }, "S", true);
    },
    "stalled",
  );
  assert.deepEqual(needsText(lines), ["Critical: A job stopped moving for an unused local variable in arrow/s.py at 23:21 UTC: no change for 41 min at review"]);
});

test("a stalled job that moved again needs no one", () => {
  const lines = night("night-moved", (log) => {
    log.state(100, "supervisor", "S", S1481("arrow/s.py"), "LEASED", { from: "PLANNED" });
    log.add(141, "sentinel", "job.stalled", "S has not moved for 41 min at review", { step: "review", minutes: 41, file: "arrow/s.py", rule: "python:S1481" }, "S", true);
    log.step(150, "reviewer", "S", "review", "passed");
    log.state(160, "supervisor", "S", S1481("arrow/s.py"), "MERGED", { pr: 12 });
  });
  const { markdown } = assertReportsAgree(lines, false);
  assert.match(markdown, /A job stopped moving for an unused local variable in arrow\/s\.py at 23:21 UTC/u, "What went wrong still tells the stall");
});

test("a red main gate needs you in every view", () => {
  const lines = night("night-red", (log) => {
    log.add(37, "supervisor", "gate.main", "not_ok", { when: "after_merge", pr: 11, sha: "0123456789abcdef0123456789abcdef01234567", status: "ERROR" }, "A");
    log.add(37, "supervisor", "merges.held_by_crew", "main's gate is ERROR after pull request 11, so merges are held", { when: "after_merge", pr: 11, status: "ERROR", note: "fix main" }, "A", true);
  });
  const [item, ...rest] = needsText(lines);
  assert.deepEqual(rest, []);
  assert.match(item ?? "", /^Main's SonarQube gate is ERROR at 0123456 after pull request 11, so merges are held: /u);
});
