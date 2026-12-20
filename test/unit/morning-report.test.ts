import assert from "node:assert/strict";
import { test } from "node:test";
import { localTime } from "../../src/report/local-time.js";
import { buildReport, CONTINUED_RUN, reportFacts } from "../../src/report/morning-report.js";
import { closingLine } from "../../src/report/night-charts.js";
import { spokenClosing } from "../../src/report/voice.js";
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
      line("00:05", "step.done", "fix: passed", { step: "fix", tokens: 1200, runs: 1, runs_without_tokens: 0 }),
      line("00:13", "crew.start", CONTINUED_RUN, { max_jobs: 5, max_fixer_runs: 12, stopped_at: "2026-12-17T00:12:00.000Z", crashed: true }),
      line("00:13", "crew.resumed", "", { step: "review", number: 9, of: 15, round: 2, stopped_at: "2026-12-17T00:12:00.000Z", crashed: true }),
      line("00:20", "job.state", "MERGED", { ...job, state: "MERGED" }),
      line("00:30", "job.state", "PARKED(conflict)", { ...job, state: "PARKED", note: "# not a [heading](x)\n" }, true),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "Africa/Nairobi",
  );
  const titles = report.split("\n").filter((text) => text.startsWith("## "));
  assert.deepEqual(titles, [
    "## 1. Needs you",
    "## 2. What went wrong",
    "## 3. Done",
    "## 4. What went well",
    "## 5. Sign-offs",
    "## 6. Night health",
    "## 7. Tokens and value",
    "## 8. SonarQube before and after",
    "## 9. Follow-ups",
  ]);
  assert.match(report, /^# Ewoibuilds Night Crew: Morning Report\n\nCritical first: /u);
  assert.match(report, /03:12 the process crashed\. 03:13 picked up again from step 9 of 15\./);
  assert.match(report, /The dashboard of this night is `runs\/2026-12-17\/morning-report-night-1\.html`\. Check the log chain with `node dist\/src\/main\.js verify-log`\.\n$/u);
  assert.match(report, /crashed at 03:12 EAT, picked up at 03:13 EAT from step 9 of 15 \(review\) in round 2\n/);
  assert.match(report, /python:S1481 in library\/core\.py, merged in pull request 7 at 03:20 EAT/);
  assert.match(report, /- Fixer: 1200 tokens in 1 run\n/);
  assert.match(report, /Before: 9 open issues\n- After: not read/);
  assert.ok(report.includes(String.raw`\# not a \[heading\](x)`));
});

const restartsIn = (report: string): string[] => report.split("\n").filter((text) => /^- (crashed|stopped|started)/.test(text));

test("a restart that was cut short is listed before the one that continued", () => {
  const first = { stopped_at: "2026-12-17T00:12:00.000Z", crashed: true };
  const second = { stopped_at: "2026-12-17T00:14:00.000Z", crashed: true };
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run"),
      line("00:13", "crew.start", CONTINUED_RUN, first),
      line("00:14", "job.state", "QUARANTINED", { state: "QUARANTINED" }, true),
      line("00:20", "crew.start", CONTINUED_RUN, second),
      line("00:21", "crew.resumed", "", { ...second, step: "lease", number: 1, of: 15 }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "Africa/Nairobi",
  );
  assert.deepEqual(restartsIn(report), [
    "- crashed at 03:12 EAT, started again at 03:13 EAT, but stopped again before it could continue",
    "- crashed at 03:14 EAT, picked up at 03:21 EAT from step 1 of 15 (lease)",
  ]);
});

test("a continued start without earlier log lines claims nothing about the stop", () => {
  const report = buildReport([line("00:13", "crew.start", CONTINUED_RUN)], "Africa/Nairobi");
  assert.deepEqual(restartsIn(report), ["- started again at 03:13 EAT, and the log has nothing from before that"]);
});

test("a log without events gives a report without numbers", () => {
  const report = buildReport([]);
  assert.match(report, /Nothing was merged/);
  assert.match(report, /The run has no recorded stop/);
  assert.match(report, /## 1\. Needs you\n\nNothing needs you\. Go get coffee\.\n/);
  assert.match(report, /## 7\. Tokens and value\n\n- Verdict: Not worth it yet: no job started\./);
});

const jobLine = (job: string, time: string, event: string, result: string, data: LogLine["data"] = {}): LogLine => ({
  ...line(time, event, result, data),
  job_id: job,
});

const LIMITS = { max_jobs: 20, max_fixer_runs: 40, max_pull_requests: 10, max_merges: 5, max_wasted_share: 0.5 };
const WHERE = { file: "library/core.py", rule: "python:S1481" };
const spent = (step: string, tokens: number, runs: number, missing = 0, attempt = 1) => ({
  step,
  tokens,
  runs,
  runs_without_tokens: missing,
  attempt,
  ...WHERE,
});
const leased = (job: string, time: string): LogLine => jobLine(job, time, "job.state", "LEASED", { state: "LEASED", from: "PLANNED" });

const sectionOf = (report: string): string => report.slice(report.indexOf("## 7."), report.indexOf("## 8."));

/** Job A merged its first candidate after an update; B merged its second; C has a log without these facts. */
const CANDIDATE_NIGHT: readonly LogLine[] = [
  line("00:00", "crew.start", "new run", LIMITS),
  jobLine("A", "00:01", "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 1, candidates: 2 }),
  jobLine("A", "00:02", "step.done", "merge: passed", { step: "merge", tested_sha: "b", merged_sha: "c", updated: true, updates: 1 }),
  jobLine("A", "00:02", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 1 }),
  jobLine("B", "00:03", "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 1, candidates: 2 }),
  jobLine("B", "00:04", "step.done", "decide: passed", { step: "decide", candidate: 1, candidate_failed: "the pytest-3.14 check failed" }),
  jobLine("B", "00:04", "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 2, candidates: 2 }),
  jobLine("B", "00:05", "step.done", "merge: passed", { step: "merge", tested_sha: "d", merged_sha: "d", updated: false, updates: 0 }),
  jobLine("B", "00:05", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 2 }),
  jobLine("C", "00:06", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 3 }),
  line("00:40", "crew.stop", "window_closed"),
];

test("a Done line says which candidate merged, why the one before failed, and when the branch was updated and retested", () => {
  const report = buildReport(CANDIDATE_NIGHT, "UTC");
  const done = report.slice(report.indexOf("## 3."), report.indexOf("## 4.")).split("\n").filter((text) => text.startsWith("- "));
  assert.equal(done.length, 3, done.join("\n"));
  assert.match(done[0] ?? "", /merged in pull request 1 at .+; behaviour check: [^;]+; candidate 1 of 2; updated to the latest main and retested$/u);
  assert.match(done[1] ?? "", /merged in pull request 2 at .+; behaviour check: [^;]+; candidate 2 of 2; candidate 1 failed because the pytest-3\.14 check failed\. Attempt 1 \(commit not recorded\) failed the pytest-3\.14 check; attempt 2 fixed it\.$/u);
  assert.match(done[2] ?? "", /merged in pull request 3 at .+; behaviour check: [^;]+$/u, "a log without the facts gives the line as before");
});

test("the PR list names the attempt that failed the SonarQube gate, by its short sha, and the attempt that fixed it", () => {
  const sha = "abc1234".padEnd(40, "0");
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      jobLine("B", "00:03", "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 1, candidates: 2 }),
      jobLine("B", "00:04", "step.done", "decide: passed", { step: "decide", candidate: 1, candidate_failed: "the gate is ERROR", candidate_sha: sha }),
      jobLine("B", "00:04", "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 2, candidates: 2 }),
      jobLine("B", "00:05", "step.done", "merge: passed", { step: "merge", tested_sha: "d", merged_sha: "d", updated: false, updates: 0 }),
      jobLine("B", "00:05", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 2 }),
      jobLine("C", "00:06", "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 1, candidates: 2 }),
      jobLine("C", "00:07", "step.done", "decide: passed", { step: "decide", candidate: 1, candidate_failed: "the Fixer ended with exit code 1", candidate_sha: null }),
      jobLine("C", "00:07", "step.done", "begin_attempt: passed", { step: "begin_attempt", candidate: 2, candidates: 2 }),
      jobLine("C", "00:08", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 3 }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "UTC",
  );
  const done = report.slice(report.indexOf("## 3."), report.indexOf("## 4.")).split("\n").filter((text) => text.startsWith("- "));
  assert.match(done[0] ?? "", /pull request 2 .+\. Attempt 1 \(commit abc1234\) failed the SonarQube gate; attempt 2 fixed it\.$/u);
  assert.ok(!(done[1] ?? "").includes("Attempt 1"), "a Fixer run that made no candidate failed no check");
});

test("honesty: a failing headline gets a look line, never the calm words, and an outage gets a plain headline", () => {
  const NOTHING = /Nothing needs you|Go get/u;
  const failing = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      jobLine("A", "00:01", "step.done", "verify: failed", { step: "verify" }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "UTC",
  );
  assert.doesNotMatch(failing, NOTHING);
  assert.match(failing, /## 1\. Needs you\n\nWorth a look: 1 check failed tonight\.\n/u);
  const facts = reportFacts(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      line("00:10", "model.unavailable", "the model is not reachable", { since: "2026-12-15T21:10:00.000Z" }),
      jobLine("A", "00:10", "step.done", "fix: returned", { step: "fix" }),
      jobLine("B", "00:12", "step.done", "fix: returned", { step: "fix" }),
      jobLine("C", "00:14", "step.done", "review: returned", { step: "review" }),
      line("00:20", "model.reachable", "the model is reachable again", { since: "2026-12-15T21:10:00.000Z", until: "2026-12-15T21:20:00.000Z" }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "UTC",
  );
  assert.match(facts.headline, /^The model was unavailable for 3 attempts; the crew waited and carried on; /u);
  assert.equal(facts.look, "Worth a look: the model was unavailable for 3 attempts.");
  assert.doesNotMatch(facts.headline, NOTHING);
  assert.ok(!facts.needsYou.items.some((item) => NOTHING.test(item.text)));
  assert.equal(closingLine(facts), "Worth a look: the model was unavailable for 3 attempts.", "the Supervisor's line says what needs a look");
  assert.doesNotMatch(spokenClosing(facts), NOTHING);
});

test("tokens a run did not record read not recorded, never 0", () => {
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      jobLine("A", "00:05", "step.done", "fix: passed", { step: "fix", tokens: 0, runs: 1, runs_without_tokens: 1 }),
      jobLine("A", "00:06", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 1 }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "UTC",
  );
  assert.match(report, /- Fixer: tokens not recorded in 1 run\n/u);
  assert.match(report, /- Tokens per merged fix: not recorded\n/u);
  assert.doesNotMatch(report, /- Fixer: 0 tokens/u);
});

test("a night with merged and parked jobs gives the token numbers and is worth it", () => {
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      line("00:00", "round.start", "round 1", { round: 1 }),
      line("00:01", "sonar.count", "10 open", { when: "before", open: 10, round: 1 }),
      line("00:02", "round.wait", "", { round: 1, limit: "jobs", until: "2026-12-17T00:10:00.000Z" }),
      line("00:05", "crew.alive", "round 1, no job active", { round: 1, job: null, state: null }),
      leased("A", "00:12"),
      jobLine("A", "00:13", "step.done", "fix: passed", spent("fix", 3000, 1)),
      jobLine("A", "00:14", "step.done", "review: passed", spent("review", 1000, 1)),
      jobLine("A", "00:15", "intent.written", "open_pr"),
      jobLine("A", "00:16", "intent.written", "merge"),
      jobLine("A", "00:17", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 1 }),
      leased("B", "00:18"),
      jobLine("B", "00:19", "step.done", "fix: failed", spent("fix", 1000, 1)),
      jobLine("B", "00:20", "job.state", "PARKED(conflict)", { ...WHERE, state: "PARKED", park: "conflict" }),
      line("00:20", "round.start", "round 2", { round: 2 }),
      line("00:21", "sonar.count", "9 open", { when: "before", open: 9, round: 2 }),
      line("00:22", "scout.wait", "no answer", { round: 2, what: "the open issues", try: 1, until: "2026-12-17T00:27:00.000Z" }),
      line("00:24", "crew.alive", "round 2, no job active", { round: 2, job: null, state: null }),
      line("00:40", "sonar.count", "8 open", { when: "after", open: 8 }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "UTC",
  );
  assert.deepEqual(sectionOf(report).split("\n").slice(2, 13), [
    "- Verdict: Worth it: 1 fix merged, and 20% of the tokens went to jobs that did not merge (at most 50%).",
    "- Fixer: 4000 tokens in 2 runs",
    "- Reviewer: 1000 tokens in 1 run",
    "- Total: 5000 tokens in 3 runs",
    "- Limits used: jobs 2 of 20, Fixer runs 2 of 40, pull requests 1 of 10, merges 1 of 5",
    "- Tokens per job outcome: merged 4000 (1 job), held 0 (0 jobs), parked 1000 (1 job), superseded 0 (0 jobs), quarantined 0 (0 jobs), still open 0 (0 jobs)",
    "- Tokens per merged fix: 5000 (5000 tokens over 1 merged fix)",
    "- SonarQube issues removed per 100,000 tokens: 40.0, from 10 open issues in round 1 to 8 in the reading after the window closed",
    "- Tokens on jobs that did not merge: 20%",
    "- Costliest park reasons: conflict 1000 tokens (1 job)",
    "- Runs without a token count: none",
  ]);
  assert.match(report, /Rounds: 2\./);
  assert.match(report, /Time: worked 27 min, waited for pacing or a used-up limit 8 min, waited for SonarQube or GitHub to answer the scout or plan 5 min, idle 0 s, down 0 s\./);
  assert.match(report, /Limits used up: none\./);
});

test("a night without merges is not worth it yet, names its cause and the runs without a token count", () => {
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      line("00:01", "sonar.count", "10 open", { when: "before", open: 10, round: 1 }),
      leased("A", "00:02"),
      jobLine("A", "00:03", "step.done", "fix: failed", spent("fix", 2000, 2, 1)),
      jobLine("A", "00:04", "step.done", "fix: passed", spent("fix", 500, 1, 0, 2)),
      jobLine("A", "00:05", "step.done", "review: passed", spent("review", 0, 1, 1, 2)),
      jobLine("A", "00:06", "job.state", "PARKED(gate)", { ...WHERE, state: "PARKED", park: "conflict" }),
      line("00:07", "limit.reached", "", { limit: "fixerRuns", count: 2, max: 2, at: "2026-12-17T00:04:00.000Z" }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "UTC",
  );
  const section = sectionOf(report);
  assert.match(section, /- Verdict: Not worth it yet: no fix merged\.\n/);
  assert.match(section, /- Tokens per merged fix: no fix merged\n/);
  assert.match(section, /removed per 100,000 tokens: 0\.0, from 10 open issues in round 1 to 10 in the count of round 1, as there is no reading after the night/);
  assert.match(section, /- Tokens on jobs that did not merge: 100% of the runs with a token count \(2 of 4 runs\)\n/);
  assert.match(
    section,
    /- Runs without a token count: 2, and their tokens are not guessed\n {2}- Fixer, python:S1481 in library\/core\.py, attempt 1: 1 run\n {2}- Reviewer, python:S1481 in library\/core\.py, attempt 2: 1 run\n/,
  );
  assert.match(report, /Limits used up: all 2 Fixer runs at 00:04 UTC\./);
  assert.match(report, /waited for pacing or a used-up limit 33 min/);
});

test("the token lines give the cost estimate at API prices, and say when only some runs reported one", () => {
  const withUsd = (data: ReturnType<typeof spent>, usdMicros: number, missing: number) => ({ ...data, usd_micros: usdMicros, runs_without_usd: missing });
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      leased("A", "00:01"),
      jobLine("A", "00:02", "step.done", "fix: failed", withUsd(spent("fix", 3000, 2), 100_000, 1)),
      jobLine("A", "00:03", "step.done", "fix: passed", withUsd(spent("fix", 1000, 1, 0, 2), 50_000, 0)),
      jobLine("A", "00:04", "step.done", "review: passed", withUsd(spent("review", 1000, 1, 0, 2), 51_146, 0)),
      jobLine("A", "00:05", "job.state", "MERGED", { ...WHERE, state: "MERGED" }),
    ],
    "UTC",
  );
  assert.deepEqual(sectionOf(report).split("\n").slice(3, 6), [
    "- Fixer: 4000 tokens in 3 runs, estimated $0.15 at API prices for 2 of 3 runs",
    "- Reviewer: 1000 tokens in 1 run, estimated $0.05 at API prices",
    "- Total: 5000 tokens in 4 runs, estimated $0.20 at API prices for 3 of 4 runs",
  ]);
  const whole = buildReport([line("00:00", "crew.start", "new run", LIMITS), jobLine("A", "00:02", "step.done", "fix: passed", withUsd(spent("fix", 1000, 1), 150_000, 0))], "UTC");
  assert.match(sectionOf(whole), /- Total: 1000 tokens in 1 run, estimated \$0\.15 at API prices\n/);
  const none = buildReport([line("00:00", "crew.start", "new run", LIMITS), jobLine("A", "00:02", "step.done", "fix: passed", withUsd(spent("fix", 1000, 1), 0, 1))], "UTC");
  assert.match(sectionOf(none), /- Total: 1000 tokens in 1 run\n/, "no run reported an estimate, so there is none");
});

test("with some runs missing a token count, the share says what it rests on and the verdict only looks worth it", () => {
  const night = (missing: number): LogLine[] => [
    line("00:00", "crew.start", "new run", LIMITS),
    leased("A", "00:01"),
    jobLine("A", "00:02", "step.done", "fix: passed", spent("fix", 4000, 2, missing)),
    jobLine("A", "00:03", "job.state", "MERGED", { ...WHERE, state: "MERGED" }),
    leased("B", "00:04"),
    jobLine("B", "00:05", "step.done", "fix: failed", spent("fix", 1000, 1)),
    jobLine("B", "00:06", "job.state", "PARKED(conflict)", { ...WHERE, state: "PARKED", park: "conflict" }),
  ];
  const partial = sectionOf(buildReport(night(1), "UTC"));
  assert.ok(
    partial.includes(
      "- Verdict: Looks worth it from 2 of 3 runs with a token count: 1 fix merged, and 20% of the tokens of the runs with a token count (2 of 3 runs) went to jobs that did not merge (at most 50%).\n",
    ),
    partial,
  );
  assert.ok(partial.includes("- Tokens on jobs that did not merge: 20% of the runs with a token count (2 of 3 runs)\n"), partial);
  assert.ok(!partial.includes("Worth it:"), "no plain Worth it while a run has no count");
  const whole = sectionOf(buildReport(night(0), "UTC"));
  assert.ok(whole.includes("- Verdict: Worth it: 1 fix merged, and 20% of the tokens went to jobs that did not merge (at most 50%).\n"), whole);
  assert.ok(!whole.includes("runs with a token count"), whole);
});

test("too many tokens on jobs that did not merge is not worth it yet, and the costliest park reason is the cause", () => {
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      leased("A", "00:01"),
      jobLine("A", "00:02", "step.done", "fix: passed", spent("fix", 1000, 1)),
      jobLine("A", "00:03", "job.state", "MERGED", { ...WHERE, state: "MERGED" }),
      leased("B", "00:04"),
      jobLine("B", "00:05", "step.done", "fix: passed", spent("fix", 3000, 1)),
      jobLine("B", "00:06", "job.state", "PARKED(conflict)", { ...WHERE, state: "PARKED", park: "conflict" }),
    ],
    "UTC",
  );
  assert.match(
    sectionOf(report),
    /- Verdict: Not worth it yet: 75% of the tokens went to jobs that did not merge \(more than 50%\), the costliest park reason was conflict 3000 tokens \(1 job\)\.\n/,
  );
});

const held = (job: string, time: string, by: "policy" | "switch", kind: string, pr: number): LogLine =>
  jobLine(job, time, "job.state", `HELD_FOR_PERSON(${by})`, { file: `x/${job}`, rule: "python:S1", state: "HELD_FOR_PERSON", held: by, kind, mode: by === "policy" ? "pr-only" : "automerge", pr });

test("held jobs are one line per reason with their pull requests, then the merges the switch held", () => {
  const report = buildReport(
    [
      line("00:00", "crew.start", "new run", LIMITS),
      jobLine("A", "00:01", "step.done", "fix: passed", spent("fix", 2000, 1)),
      held("A", "00:02", "policy", "other", 4),
      held("B", "00:03", "switch", "library", 5),
      held("C", "00:04", "policy", "other", 6),
      held("D", "00:05", "switch", "tests", 7),
      jobLine("E", "00:06", "step.done", "fix: passed", spent("fix", 1000, 1)),
      jobLine("E", "00:06", "job.state", "MERGED", { ...WHERE, state: "MERGED", pr: 8 }),
      line("00:40", "crew.stop", "window_closed"),
    ],
    "UTC",
  );
  const part = report.slice(report.indexOf("## 1. Needs you"), report.indexOf("## 2."));
  assert.equal(
    part,
    [
      "## 1. Needs you",
      "",
      "- Held for a person, by policy, other changes are pr-only: pull requests 4, 6",
      "- Held for a person, merges were switched off (state/HOLD_MERGES): pull requests 5, 7",
      "",
      "",
    ].join("\n"),
  );
  assert.match(report, /\nMerges held: 2 \(switch on\)\n/);
  assert.ok(!report.slice(report.indexOf("## 2."), report.indexOf("## 3.")).includes("HELD"), "a held job is not parked");
  // A held job waits for a person: it is its own outcome, and its tokens are not counted as wasted.
  assert.match(sectionOf(report), /merged 1000 \(1 job\), held 2000 \(1 job\), parked 0 \(0 jobs\)/);
  assert.match(sectionOf(report), /- Tokens on jobs that did not merge: 0%, not counting jobs held for a person\n/);
});

/** Rehearsal 4's issue found again in two rounds, and a job superseded before its push, all while pull requests are open. */
const ALREADY_COVERED_NIGHT: readonly LogLine[] = [
  line("00:00", "crew.start", "new run", LIMITS),
  line("00:01", "scout.known", "issue AZ-1 already has pull request 25", { issue: "AZ-1", job: "AZ-1.old", state: "HELD_FOR_PERSON", pr: 25, round: 1 }),
  line("00:31", "scout.known", "issue AZ-1 already has pull request 25", { issue: "AZ-1", job: "AZ-1.old", state: "HELD_FOR_PERSON", pr: 25, round: 2 }),
  jobLine("AZ-2.new", "00:40", "step.done", "push: superseded", { step: "push", covered_by: "AZ-2.old", pr: 26 }),
  jobLine("AZ-2.new", "00:40", "job.state", "SUPERSEDED", { ...WHERE, issue: "AZ-2", state: "SUPERSEDED", from: "ANALYSING", note: "another pull request already covers this issue" }),
  line("01:00", "crew.stop", "window_closed"),
];

test("issues that already had a pull request are counted once each, as neither parked nor failed nor superseded", () => {
  const facts = reportFacts(ALREADY_COVERED_NIGHT, "UTC");
  const { alreadyHadPr, superseded, parked, open } = facts.charts.outcomes;
  assert.deepEqual({ alreadyHadPr, superseded, parked, open }, { alreadyHadPr: 2, superseded: 0, parked: 0, open: 0 });
  const report = buildReport(ALREADY_COVERED_NIGHT, "UTC");
  assert.match(report, /Already had a pull request: 2 issues \(AZ-1, AZ-2\) found again while an earlier pull request still covers it, pull requests 25, 26; no second one was opened\./u);
  assert.doesNotMatch(report, /superseded by newer work/u);
  assert.doesNotMatch(report, /## 2\. What went wrong\n\n[^\n]*AZ-2/u);
});
