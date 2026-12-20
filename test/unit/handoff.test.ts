import assert from "node:assert/strict";
import { test } from "node:test";
import { gateComment, handoffMarker, reviewComment, reviewerWords, shownReason, type EarlierCandidate } from "../../src/domain/handoff.js";
import { createMask } from "../../src/runlog/mask.js";

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };
const mask = createMask(["Zq9xLm2Pw8Rt4Vb6"]);
const ATTEMPT = `nca-${"a1".repeat(20)}`;
const SHA = "abc1234".padEnd(40, "0");
const EARLIER_SHA = "def5678".padEnd(40, "9");

const lines = (text: string | undefined): string[] => (text ?? "").split("\n");

test("an approved verdict names the Reviewer, the candidate and the time in UTC, and ends with its hidden marker", () => {
  const body = reviewComment({ attemptId: ATTEMPT, candidate: { number: 2, of: 2 }, approved: true, at: "2026-12-20T01:02:33.120Z", reasons: [] }, LINKS, mask);
  assert.deepEqual(lines(body), ["- Reviewer (Tirion, read-only) approved candidate 2 of 2 at 2026-12-20 01:02 UTC.", "", `<!-- nightcrew:handoff attempt=${ATTEMPT} kind=review -->`]);
});

test("a refused verdict says refused, and a verdict without a time says so", () => {
  const body = reviewComment({ attemptId: ATTEMPT, candidate: { number: 1, of: 2 }, approved: false, at: "2026-12-20T02:30:00.000Z", reasons: [] }, LINKS, mask);
  assert.equal(lines(body)[0], "- Reviewer (Tirion, read-only) refused candidate 1 of 2 at 2026-12-20 02:30 UTC.");
  const untimed = reviewComment({ attemptId: ATTEMPT, candidate: { number: 1, of: 2 }, approved: false, reasons: [] }, LINKS, mask);
  assert.equal(lines(untimed)[0], "- Reviewer (Tirion, read-only) refused candidate 1 of 2, at a time not recorded.");
});

test("the gate line says passed or failed on the short sha, with the SonarQube Cloud page and a recorded check run", () => {
  const passed = gateComment({ attemptId: ATTEMPT, candidate: { number: 1, of: 2 }, sha: SHA, passed: true, prNumber: 7, sonarProject: "owner_fork", checkRunId: 42 }, LINKS);
  assert.deepEqual(lines(passed), [
    "- SonarQube quality gate on abc1234: passed ([SonarQube Cloud](https://sonarcloud.io/summary/new_code?id=owner_fork&pullRequest=7), [GitHub check run](https://github.com/owner/fork/runs/42)), for candidate 1 of 2.",
    "",
    `<!-- nightcrew:handoff attempt=${ATTEMPT} kind=gate sha=${SHA} -->`,
  ]);
  const failed = gateComment({ attemptId: ATTEMPT, candidate: { number: 2, of: 2 }, sha: SHA, passed: false, prNumber: 7, sonarProject: "owner_fork" }, LINKS);
  assert.equal(lines(failed)[0], "- SonarQube quality gate on abc1234: failed ([SonarQube Cloud](https://sonarcloud.io/summary/new_code?id=owner_fork&pullRequest=7)), for candidate 2 of 2.");
  const unlinked = gateComment({ attemptId: ATTEMPT, candidate: { number: 1, of: 2 }, sha: SHA, passed: true, prNumber: 7, sonarProject: "bad project", checkRunId: 42 }, {});
  assert.equal(lines(unlinked)[0], "- SonarQube quality gate on abc1234: passed, for candidate 1 of 2.", "no link without a setting that fits");
});

const earlier = (over: Partial<EarlierCandidate> = {}): EarlierCandidate => ({
  number: 1,
  status: "failed",
  detail: "the Reviewer refused the candidate (1 reason, in the findings)",
  findingSources: ["reviewer"],
  sha: EARLIER_SHA,
  pushed: true,
  reviewerReasons: [],
  ...over,
});

test("a candidate after a failed one names the earlier candidate, its commit on the fork, why it failed in the card's words, and the handoff", () => {
  const facts = { attemptId: ATTEMPT, candidate: { number: 2, of: 2 }, approved: true, at: "2026-12-20T01:02:00.000Z", reasons: [] };
  const body = reviewComment({ ...facts, earlier: earlier({ reviewerReasons: ["the loop changes its order"] }) }, LINKS, mask);
  assert.deepEqual(lines(body).slice(0, 3), [
    "- Reviewer (Tirion, read-only) approved candidate 2 of 2 at 2026-12-20 01:02 UTC.",
    `- Candidate 1 ([def5678](https://github.com/owner/fork/commit/${EARLIER_SHA})) failed because the Reviewer refused it; its findings went to Tirion for candidate 2.`,
    `- The Reviewer's words on candidate 1: "the loop changes its order".`,
  ]);
  const gate = reviewComment({ ...facts, earlier: earlier({ detail: "the gate is ERROR", findingSources: ["sonarqube"] }) }, LINKS, mask);
  assert.equal(lines(gate)[1], `- Candidate 1 ([def5678](https://github.com/owner/fork/commit/${EARLIER_SHA})) failed because the SonarQube quality gate did not pass; its findings went to Tirion for candidate 2.`);
  const unpushed = reviewComment({ ...facts, earlier: earlier({ detail: "the pytest check failed", pushed: false }) }, LINKS, mask);
  assert.equal(lines(unpushed)[1], "- Candidate 1 (def5678, never pushed) failed because the pytest check failed; its findings went to Tirion for candidate 2.");
  const unknown = reviewComment({ ...facts, earlier: earlier({ detail: "words the crew never writes" }) }, LINKS, mask);
  assert.match(lines(unknown)[1] ?? "", /^- Candidate 1 \(\[def5678\]\([^)]+\)\) failed for a reason kept in the run log; /u);
});

test("an approved candidate after one that failed the gate says so in one line, with the short sha; a refused one does not", () => {
  const facts = { attemptId: ATTEMPT, candidate: { number: 2, of: 2 }, approved: true, at: "2026-12-20T01:02:00.000Z", reasons: [] };
  const gate = earlier({ detail: "the gate is ERROR", findingSources: ["sonarqube"] });
  const body = lines(reviewComment({ ...facts, earlier: gate }, LINKS, mask));
  assert.deepEqual(body.slice(-3), ["- Attempt 1 (commit def5678) failed the SonarQube gate; attempt 2 fixed it.", "", `<!-- nightcrew:handoff attempt=${ATTEMPT} kind=review -->`]);
  assert.ok(!body.join("\n").includes("ERROR"), "never SonarQube's words");
  const refused = lines(reviewComment({ ...facts, approved: false, earlier: gate }, LINKS, mask));
  assert.ok(!refused.some((line) => line.startsWith("- Attempt ")), "nothing was fixed yet");
});

test("a reason with a link, an @mention, markup, a masked value or over 160 characters is counted, not shown", () => {
  const counted = [
    "see https://example.com/fix",
    "visit www.example.com",
    "ask @owner about it",
    "use `eval` here",
    "**bold** claim",
    "<b>markup</b>",
    "[a link](x)",
    "issue #12 again",
    "the key Zq9xLm2Pw8Rt4Vb6 is here",
    "a".repeat(161),
  ];
  for (const reason of counted) assert.equal(shownReason(reason, mask), undefined, reason);
  assert.equal(shownReason("a".repeat(160), mask), "a".repeat(160));
  assert.equal(shownReason("the snake_case name (line 4) is kept: fine, ok; it's / done - yes", mask), "the snake\\_case name (line 4) is kept: fine, ok; it's / done - yes");
  const body = reviewComment({ attemptId: ATTEMPT, candidate: { number: 1, of: 2 }, approved: false, reasons: ["a plain reason", ...counted] }, LINKS, mask);
  assert.equal(lines(body)[1], `- The Reviewer's words: "a plain reason". ${counted.length} reasons kept in the run log.`);
  for (const reason of counted) assert.ok(!(body ?? "").includes(reason), reason);
});

test("at most five reasons are shown; the rest are counted", () => {
  const reasons = ["one", "two", "three", "four", "five", "six", "seven"];
  assert.deepEqual(reviewerWords(reasons, mask), { shown: ["one", "two", "three", "four", "five"], kept: 2 });
  const body = reviewComment({ attemptId: ATTEMPT, candidate: { number: 1, of: 2 }, approved: false, reasons }, LINKS, mask);
  assert.equal(lines(body)[1], `- The Reviewer's words: "one"; "two"; "three"; "four"; "five". 2 reasons kept in the run log.`);
});

test("a marker is made only from an attempt id and a commit that fit their patterns", () => {
  assert.equal(handoffMarker("nca-x --> <b>", "review"), undefined);
  assert.equal(handoffMarker(ATTEMPT, "gate"), undefined, "a gate marker needs its commit");
  assert.equal(handoffMarker(ATTEMPT, "gate", "abc"), undefined);
  assert.equal(reviewComment({ attemptId: "bad", candidate: { number: 1, of: 2 }, approved: true, reasons: [] }, LINKS, mask), undefined);
});
