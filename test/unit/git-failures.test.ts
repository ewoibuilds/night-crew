import assert from "node:assert/strict";
import { test } from "node:test";
import { NoAnswerError } from "../../src/adapters/ask.js";
import { gitFailure } from "../../src/adapters/github.js";
import { GitError, type CodeHost } from "../../src/adapters/types.js";
import { isCriticalPark } from "../../src/domain/states.js";
import { createMask } from "../../src/runlog/mask.js";
import { TestNight } from "../support/night.js";

const REMOTE = { repo: "owner/arrow" };
const mask = createMask(["s3cret-value-for-the-mask"]);
const LOCK = "fatal: Unable to create '/srv/clone/.git/worktrees/x/index.lock': File exists.\n\nAnother git process seems to be running";

test("a git failure at the network level is a GitHub no-answer, a refusal stays a credential error, anything else is a GitError", () => {
  for (const stderr of [
    "fatal: unable to access 'https://github.com/owner/arrow.git/': Could not resolve host: github.com",
    "fatal: unable to access 'https://github.com/owner/arrow.git/': Failed to connect to github.com port 443 after 130000 ms: Connection timed out",
    "error: RPC failed; curl 56 Recv failure: Connection reset by peer\nfatal: early EOF",
    "fatal: unable to access 'https://github.com/owner/arrow.git/': The requested URL returned error: 502",
  ]) {
    const error = gitFailure(REMOTE, { command: "git fetch", exitCode: 128, stderr }, mask);
    assert.ok(error instanceof NoAnswerError, stderr);
    assert.equal(error.outage, "GitHub", stderr);
  }
  const slow = gitFailure(REMOTE, { command: "git push", exitCode: 1, stderr: "", timedOut: true }, mask);
  assert.ok(slow instanceof NoAnswerError && slow.outage === "GitHub", "a git stopped by its timeout gave no answer");

  const refused = gitFailure(REMOTE, { command: "git fetch", exitCode: 128, stderr: "fatal: Authentication failed for 'https://github.com/owner/arrow.git/'" }, mask);
  assert.equal(refused.name, "CredentialError");

  const lock = gitFailure(REMOTE, { command: "git fetch", exitCode: 128, stderr: `${LOCK} s3cret-value-for-the-mask` }, mask);
  assert.ok(lock instanceof GitError);
  assert.match(lock.firstLine, /^fatal: Unable to create .*index\.lock': File exists\.$/u);
  assert.doesNotMatch(lock.message, /s3cret/u, "masked");
});

test("a stale lock in a job's git step parks only that job as git_failed, with git's first line, and the night goes on", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const { worktrees } = night.adapters;
  let calls = 0;
  const create: typeof worktrees.create = async (worktree, baseSha) => {
    calls += 1;
    if (calls === 1) throw new GitError("git worktree add", 128, "fatal: Unable to create 'index.lock': File exists.", LOCK);
    return worktrees.create(worktree, baseSha);
  };
  night.adapters = { ...night.adapters, worktrees: Object.assign(Object.create(worktrees) as typeof worktrees, { create }) };
  assert.equal(await night.run(), "window_closed");

  assert.equal(isCriticalPark("git_failed"), true);
  const jobs = night.jobs().map(({ state, park }) => [state, park]);
  assert.deepEqual(jobs.filter(([state]) => state === "PARKED"), [["PARKED", "git_failed"]]);
  assert.ok(jobs.some(([state]) => state === "MERGED"), JSON.stringify(jobs));
  const parked = night.events("job.state").find(({ data }) => data?.["park"] === "git_failed");
  assert.equal(parked?.data?.["note"], "git failed: fatal: Unable to create 'index.lock': File exists.");
});

test("a git fetch the network broke is waited out as a GitHub outage, and the job carries on", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { worktrees } = night.adapters;
  let calls = 0;
  const create: typeof worktrees.create = async (worktree, baseSha) => {
    calls += 1;
    if (calls === 1) throw gitFailure(REMOTE, { command: "git fetch", exitCode: 128, stderr: "fatal: unable to access 'x': Could not resolve host: github.com" }, mask);
    return worktrees.create(worktree, baseSha);
  };
  night.adapters = { ...night.adapters, worktrees: Object.assign(Object.create(worktrees) as typeof worktrees, { create }) };
  Object.assign(night.adapters.codeHost as CodeHost, { ping: async () => undefined });
  assert.equal(await night.run(), "window_closed");

  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["MERGED", null]]);
  assert.deepEqual(night.events("outage.started").map(({ data }) => data?.["service"]), ["GitHub"]);
  assert.equal(night.events("outage.ended").length, 1);
});
