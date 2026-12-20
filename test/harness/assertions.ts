import assert from "node:assert/strict";
import { CONTINUED_RUN } from "../../src/report/morning-report.js";
import { verifyLog } from "../../src/runlog/verify.js";
import { keyOfBranch } from "../fakes/code-host.js";
import type { JobEnd, TestNight } from "../support/night.js";

/** Each of these calls happens at most once per attempt, whatever happens to the crew. */
const ONCE_PER_ATTEMPT = ["fixer", "verifier", "breaker", "analyse", "reviewer"];

export function assertEnds(night: TestNight, expected: readonly JobEnd[]): void {
  assert.deepEqual(night.jobs(), expected);
}

export function assertOneOfEverything(night: TestNight): void {
  const { branches, pullRequests } = night.world.state;
  for (const [branch, { pushes }] of Object.entries(branches)) assert.equal(pushes, 1, `pushes of ${branch}`);
  assert.equal(new Set(pullRequests.map(({ branch }) => keyOfBranch(branch))).size, pullRequests.length, "one pull request per job key");
  for (const { number, merges } of pullRequests) assert.ok(merges <= 1, `merges of pull request ${number}`);
  const merged = night.jobs().filter(({ state }) => state === "MERGED").length;
  assert.equal(pullRequests.filter(({ merges }) => merges === 1).length, merged, "merged jobs and merged pull requests");
}

export function assertNothingRepeated(night: TestNight): void {
  // Rounds are numbered per night, and a stop that finishes the night makes the next start a new night with round 1.
  const rounds = new Set(night.events("round.start").map(({ run_id, data }) => `${run_id} ${String(data?.["round"])}`)).size;
  assert.equal(night.world.calls("scout").length, rounds, "the issues were read once per round");
  for (const name of ONCE_PER_ATTEMPT) {
    const subjects = night.world.calls(name).map(({ subject }) => subject);
    assert.deepEqual(subjects, [...new Set(subjects)], `${name} ran twice for one attempt`);
  }
  const handoffs = night.events("agent.handoff").map(({ data }) => data?.["delivery"]);
  assert.deepEqual(handoffs, [...new Set(handoffs)], "one agent.handoff line per delivery");
}

export function assertFirstAttempt(night: TestNight, issueKey: string, status: "killed" | "running"): void {
  const statuses = night.withStore((store) =>
    store.jobs
      .all()
      .filter((job) => job.issueKey === issueKey)
      .flatMap((job) => store.attempts.ofJob(job.key).map((attempt) => attempt.status)),
  );
  assert.equal(statuses[0], status, "the status of attempt 1");
}

export function assertLogIsWhole(night: TestNight): void {
  assert.deepEqual(verifyLog(night.folders.runs).problems, []);
}

/** A restart that was killed before it could resume has no `crew.resumed` line, but it still counts as a continued start. */
export function assertRestarts(night: TestNight, expected: number): void {
  const starts = night.events("crew.start").filter(({ result }) => result === CONTINUED_RUN);
  assert.equal(starts.length, expected, "continued starts in the log");
  for (const { data } of starts) {
    assert.equal(typeof data?.["stopped_at"], "string", "a continued start says when the crew stopped");
    assert.equal(typeof data?.["crashed"], "boolean", "a continued start says whether the crew crashed");
  }
  const lines = night.report().split("\n");
  const resumed = lines.filter((line) => /^- (crashed|stopped) at .+, picked up at .+ from step \d+ of \d+ \(/.test(line));
  const cutShort = lines.filter((line) => /^- (crashed|stopped) at .+, started again at .+, but stopped again before it could continue$/.test(line));
  assert.equal(resumed.length, night.events("crew.resumed").length, "resumes in the Morning Report");
  assert.equal(resumed.length + cutShort.length, expected, "continued starts in the Morning Report");
}

/** A kill or a hang-up never finishes the night: every start continued the same run, with the same window end. */
export function assertOneNight(night: TestNight): void {
  const starts = night.events("crew.start");
  assert.equal(new Set(starts.map(({ run_id }) => run_id)).size, 1, "every start belongs to the same night");
  assert.equal(new Set(starts.map(({ data }) => data?.["window_end"])).size, 1, "every start has the same window end");
  assert.deepEqual(night.events("night.closed"), [], "no night was closed at a start");
}

export function assertResumedAt(night: TestNight, step: string): void {
  assert.equal(night.events("crew.resumed").at(-1)?.data?.["step"], step, "the step the last resume started from");
}
