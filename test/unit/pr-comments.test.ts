import assert from "node:assert/strict";
import { test } from "node:test";
import type { CrewAdapters } from "../../src/adapters/types.js";
import { crash } from "../support/crash.js";
import { TestNight } from "../support/night.js";

const LINKS = { githubRepo: "owner/fork", sonarProject: "owner_fork" };

const commentsOf = (night: TestNight, pr = 1): readonly string[] => night.world.state.comments?.[String(pr)] ?? [];

const results = (night: TestNight): string[] => night.events("pr.comment").map(({ result, data }) => `${String(data?.["kind"])} ${result}`);

function changeGate(night: TestNight, read: CrewAdapters["gate"]["read"]): void {
  night.adapters = { ...night.adapters, gate: { ...night.adapters.gate, read } };
}

test("a merged job's pull request gets the Reviewer's approval and the gate's pass, once each, with their markers", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  assert.equal(await night.run(LINKS), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  const [review, gate, ...more] = commentsOf(night);
  assert.deepEqual(more, []);
  assert.match(review ?? "", /^- Reviewer \(Tirion, read-only\) approved candidate 1 of 2 at \d{4}-\d\d-\d\d \d\d:\d\d UTC\.\n\n<!-- nightcrew:handoff attempt=nca-[0-9a-f]{40} kind=review -->$/u);
  const head = night.world.state.pullRequests[0]?.headSha ?? "";
  assert.match(gate ?? "", new RegExp(`^- SonarQube quality gate on ${head.slice(0, 7)}: passed \\(\\[SonarQube Cloud\\]\\(https://sonarcloud\\.io/summary/new_code\\?id=owner_fork&pullRequest=1\\)\\), for candidate 1 of 2\\.\n\n<!-- nightcrew:handoff attempt=nca-[0-9a-f]{40} kind=gate sha=${head} -->$`, "u"));
  assert.deepEqual(results(night), ["review posted", "gate posted"]);
});

test("a gate that fails on the pull request head is posted as failed, and the job parks as before", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { read } = night.adapters.gate;
  changeGate(night, async (target) => (night.world.state.pullRequests.length > 0 ? { sha: target.sha, status: "ERROR", complete: true, problems: [] } : read(target)));
  await night.run(LINKS);
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["PARKED", "gate_not_ok"]]);
  const gate = commentsOf(night)[1] ?? "";
  assert.match(gate, /^- SonarQube quality gate on [0-9a-f]{7}: failed \(\[SonarQube Cloud\]/u);
});

test("the second candidate's pull request names the refused first one, its commit on the fork, why, and the Reviewer's words", async (t) => {
  const night = TestNight.with(t, { 1: { approved: [false, true] } });
  await night.run(LINKS);
  assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [["MERGED", 2]]);
  const first = night.withStore((store) => {
    const [job] = store.jobs.all();
    return store.intents.ofJob(job?.key ?? "", "push")[0]?.sha ?? "";
  });
  const review = (commentsOf(night)[0] ?? "").split("\n");
  assert.match(review[0] ?? "", /^- Reviewer \(Tirion, read-only\) approved candidate 2 of 2 at /u);
  assert.equal(review[1], `- Candidate 1 ([${first.slice(0, 7)}](https://github.com/owner/fork/commit/${first})) failed because the Reviewer refused it; its findings went to Tirion for candidate 2.`);
  assert.equal(review[2], `- The Reviewer's words on candidate 1: "reviewer: the change is too wide".`);
});

test("after a crash right after the post, the restart finds the marker and posts no second comment", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "pr.comment:review", LINKS);
  assert.equal(commentsOf(night).length, 1, "posted before the crash");
  assert.equal(await night.run(LINKS), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  const comments = commentsOf(night);
  assert.equal(comments.filter((body) => body.includes("kind=review")).length, 1, "one review comment");
  assert.equal(comments.filter((body) => body.includes("kind=gate")).length, 1, "one gate comment");
  assert.deepEqual(results(night), ["review posted", "review already_posted", "gate posted"]);
});

test("a comment GitHub refuses is one skipped line and changes nothing else in the night", async (t) => {
  const plain = TestNight.with(t, { 1: {} });
  const failing = TestNight.with(t, { 1: {} });
  failing.world.change(() => ({ commentsFail: true }));
  assert.equal(await plain.run(LINKS), "window_closed");
  assert.equal(await failing.run(LINKS), "window_closed");
  assert.deepEqual(failing.jobs(), plain.jobs());
  const steps = (night: TestNight): string[] => night.events("step.done").map(({ result }) => result);
  assert.deepEqual(steps(failing), steps(plain));
  assert.deepEqual(commentsOf(failing), []);
  const skipped = failing.events("pr.comment");
  assert.deepEqual(skipped.map(({ result, data }) => [data?.["kind"], result]), [["review", "skipped"], ["gate", "skipped"]]);
  assert.match(String(skipped[0]?.data?.["reason"]), /did not add the comment \(500\)/u);
  assert.equal(failing.world.state.pullRequests[0]?.status, "merged");
});
