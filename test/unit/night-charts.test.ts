import assert from "node:assert/strict";
import { test } from "node:test";
import { reportFacts } from "../../src/report/morning-report.js";
import { SUGGEST } from "../../src/report/night-charts.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { cleanNight, NightLog, restartNight, roughNight, S1481 } from "../support/night-logs.js";

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };
const charts = (lines: readonly LogLine[]) => reportFacts(lines, "UTC", { links: LINKS }).charts;

test("lanes: one per role that wrote that night, in pipeline order, with each job's handoffs", () => {
  const { lanes, handoffs } = charts(cleanNight());
  assert.deepEqual(lanes.map(({ role }) => role), ["scout", "planner", "fixer", "verifier", "breaker", "reviewer", "supervisor"]);
  const fixer = lanes.find(({ role }) => role === "fixer");
  assert.equal(fixer?.spans.length, 3);
  assert.deepEqual(fixer?.spans[0] && { job: fixer.spans[0].job, rule: fixer.spans[0].rule, result: fixer.spans[0].result }, { job: "A", rule: "python:S1481", result: "fix passed" });
  const path = handoffs.filter(({ job }) => job === "A").map(({ from, to }) => `${from}>${to}`);
  assert.deepEqual(path, ["scout>planner", "planner>supervisor", "supervisor>fixer", "fixer>verifier", "verifier>breaker", "breaker>reviewer", "reviewer>supervisor", "supervisor>verifier", "verifier>supervisor"]);
  for (const { fromMs, toMs } of handoffs) assert.ok(fromMs <= toMs);
  const supervisor = lanes.find(({ role }) => role === "supervisor");
  assert.equal(supervisor?.spans.filter(({ job }) => job === "A").at(-1)?.result, "merged");
});

test("lanes go on after a restart line, and no span crosses it", () => {
  const lines = restartNight();
  const restart = Date.parse(lines.find(({ event, result }) => event === "crew.start" && result === "continued run")?.time ?? "");
  const { lanes, handoffs } = charts(lines);
  const fixer = lanes.find(({ role }) => role === "fixer")?.spans ?? [];
  assert.equal(fixer.length, 2, "the fix before the crash and the fix after it");
  assert.ok(fixer.every(({ from, to }) => to < restart || from > restart));
  assert.ok(fixer.some(({ from }) => from > restart));
  assert.ok(!handoffs.some(({ fromMs, toMs }) => fromMs < restart && toMs > restart), "nothing is handed across the restart");
  assert.ok(lanes.find(({ role }) => role === "reviewer")?.spans.some(({ from }) => from > restart));
});

test("outcomes count how each job ended, and parks by reason, most first", () => {
  const { outcomes } = charts(roughNight());
  assert.deepEqual({ ...outcomes, parkedBy: undefined }, { merged: 1, held: 1, parked: 3, skipped: 0, superseded: 0, open: 0, parkedBy: undefined });
  assert.deepEqual(outcomes.parkedBy.map(({ reason, count, group }) => [reason, count, group]), [
    ["attempts_exhausted", 2, "model"],
    ["review_undecided", 1, "review"],
  ]);
  assert.equal(outcomes.parkedBy[0]?.words, "every candidate failed");
});

test("the rule scorecard counts jobs, attempts, passes, merges, parks, refusals and gate fails per rule", () => {
  const scores = charts(roughNight()).ruleScores;
  const byRule = new Map(scores.map((score) => [score.rule, score]));
  assert.deepEqual(byRule.get("python:S125"), { rule: "python:S125", words: "commented-out code", jobs: 2, attempts: 2, passed: 0, merged: 0, parked: 2, refusals: 0, gateFails: 0, successRate: 0 });
  assert.equal(byRule.get("python:S3776")?.refusals, 2);
  assert.deepEqual(byRule.get("python:S1481") && { jobs: byRule.get("python:S1481")?.jobs, merged: byRule.get("python:S1481")?.merged, rate: byRule.get("python:S1481")?.successRate }, { jobs: 2, merged: 1, rate: 0.5 });
  assert.equal(charts(cleanNight()).ruleScores[0]?.successRate, 1);
});

test("rule suggestions fire at their thresholds and not below, and only suggest", () => {
  const rough = charts(roughNight()).suggestions;
  assert.deepEqual(rough.map(({ kind, rule, file }) => [kind, rule, file]), [
    ["pr_only", "python:S125", "arrow/parser.py"],
    ["person_reads", "python:S3776", undefined],
  ]);
  for (const { text } of rough) assert.match(text, /the table in src\/config\/autonomy\.ts decides\)$/u);
  assert.deepEqual(charts(cleanNight()).suggestions.map(({ kind, rule }) => [kind, rule]), [["keep", "python:S1481"]]);

  const below = new NightLog("run-below", "2026-12-18T21:00:00.000Z");
  below.add(0, "supervisor", "crew.start", "new run");
  below.job(10, "P1", { rule: "python:S125", file: "arrow/parser.py" }, { kind: "parked" });
  below.job(50, "P2", { rule: "python:S125", file: "arrow/other.py" }, { kind: "parked" });
  below.job(90, "R", { rule: "python:S3776", file: "arrow/arrow.py" }, { kind: "parked", park: "review_undecided", refusals: SUGGEST.refusals - 1 });
  below.job(130, "A", S1481("arrow/a.py"), { kind: "merged", pr: 1 });
  below.job(170, "B", S1481("arrow/b.py"), { kind: "merged", pr: 2 });
  below.add(480, "supervisor", "crew.stop", "window_closed");
  assert.deepEqual(charts(below.lines).suggestions, [], "one park per file, one refusal and two merges suggest nothing");
});

test("flags: most urgent first, in fixed words, and one good flag on a night with nothing to decide", () => {
  const rough = charts(roughNight()).flags;
  assert.deepEqual(rough.map(({ level }) => level), ["serious", "serious", "warning", "warning", "warning", "warning"]);
  assert.deepEqual(rough[0], {
    level: "serious",
    title: "Pull request 21 waits for you",
    why: "python:S1481 in arrow/h.py: by policy, library changes are pr-only",
    suggestion: "review it and merge or close it",
    link: { label: "pull request 21", url: "https://github.com/owner/fork/pull/21" },
  });
  assert.equal(rough[1]?.suggestion, "sign in again before tonight's start");
  assert.ok(rough.some(({ title, suggestion }) => title === "A rule keeps parking in one file" && suggestion.startsWith("suggest pr-only for python:S125 in arrow/parser.py")));
  assert.deepEqual(charts(cleanNight()).flags, [
    { level: "good", title: "Nothing needs you. Go get coffee.", why: "no critical line, no held pull request, no park for a person and no open outage", suggestion: "nothing to do" },
  ]);
  const critical = [...cleanNight().slice(0, -1), ...roughNight().slice(5, 6)];
  critical.push({ ...(cleanNight().at(-1) as LogLine), result: "fatal" });
  const flags = charts(critical).flags;
  assert.equal(flags[0]?.level, "critical");
  assert.ok(flags.some(({ title }) => title === "The crew stopped early"));
});
