import assert from "node:assert/strict";
import { test } from "node:test";
import { localTime } from "../../src/report/local-time.js";
import { buildReport } from "../../src/report/morning-report.js";
import type { LogLine } from "../../src/runlog/chain.js";

const line = (time: string, event: string, result: string, data: LogLine["data"] = {}, critical = false): LogLine => ({
  time: `2026-12-17T${time}:00.000Z`,
  mono_ms: 0,
  run_id: "night-1",
  job_id: null,
  agent: "supervisor",
  event,
  result,
  data,
  prev_hash: "",
  ...(critical ? { critical: true } : {}),
});

test("times are shown in the local zone with its name", () => {
  assert.equal(localTime("2026-12-17T00:12:00.000Z", "Africa/Nairobi"), "03:12 EAT");
  assert.equal(localTime("2026-12-17T00:12:00.000Z", "UTC"), "00:12 UTC");
});

test("the report has its sections in order and takes every number from the log", () => {
  const job = { file: "library/core.py", rule: "python:S1481", pr: 7 };
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", { max_jobs: 5, max_fixer_runs: 12 }),
      line("00:01", "sonar.count", "9 open", { when: "before", open: 9 }),
      line("00:05", "step.done", "fix: passed", { step: "fix", tokens: 1200 }),
      line("00:13", "crew.resumed", "", { step: "review", number: 9, of: 15, stopped_at: "2026-12-17T00:12:00.000Z", crashed: true }),
      line("00:20", "job.state", "MERGED", { ...job, state: "MERGED" }),
      line("00:30", "job.state", "PARKED(conflict)", { ...job, state: "PARKED", note: "# not a [heading](x)\n" }, true),
      line("00:40", "crew.stop", "completed"),
    ],
    "Africa/Nairobi",
  );
  const titles = report.split("\n").filter((text) => text.startsWith("## "));
  assert.deepEqual(titles, [
    "## 1. Critical items",
    "## 2. Done",
    "## 3. Parked and why",
    "## 4. Night health",
    "## 5. Spend and limits",
    "## 6. SonarQube before and after",
  ]);
  assert.match(report, /crashed at 03:12 EAT, picked up at 03:13 EAT from step 9 of 15 \(review\)/);
  assert.match(report, /python:S1481 in library\/core\.py, merged in pull request 7 at 03:20 EAT/);
  assert.match(report, /Tokens they reported: 1200/);
  assert.match(report, /Before: 9 open issues\n- After: not read/);
  assert.ok(report.includes(String.raw`\# not a \[heading\](x)`));
});

test("a log without events gives a report without numbers", () => {
  const report = buildReport([]);
  assert.match(report, /Nothing was merged/);
  assert.match(report, /The run has no recorded stop/);
});
