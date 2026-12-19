import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { WorktreeTamperedError } from "../../src/adapters/types.js";
import { isCriticalPark } from "../../src/domain/states.js";
import { FakeSlack, sectionOf } from "../fakes/slack-server.js";
import { TestNight } from "../support/night.js";

test("a worktree changed under the crew parks the job worktree_tampered, sends one critical message and keeps the worktree", async (t) => {
  const slack = await FakeSlack.start(t);
  const night = TestNight.with(t, { 1: {} });
  const { worktrees } = night.adapters;
  const kept: string[] = [];
  // The real adapter refuses before any git call; the fake does the same at the Fixer's diff.
  const diff: typeof worktrees.diff = async (worktree) => {
    kept.push(worktree);
    throw new WorktreeTamperedError("attempt-1", ".git is a folder");
  };
  night.adapters = { ...night.adapters, worktrees: Object.assign(Object.create(worktrees) as typeof worktrees, { diff }) };
  assert.equal(await night.run({ slack: { webhooks: slack.webhooks(), allowPlainHttp: true, pollMs: 5 } }), "window_closed");

  assert.equal(isCriticalPark("worktree_tampered"), true);
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["PARKED", "worktree_tampered"]]);
  assert.ok(kept.length > 0 && kept.every((worktree) => existsSync(worktree)), "the worktree is kept for a person");
  const critical = slack.received().filter(({ route }) => route === "critical");
  assert.equal(critical.length, 1, JSON.stringify(critical.map(({ body }) => body.text)));
  assert.match(sectionOf(critical[0] ?? { body: { text: "", blocks: [] } }), /^<!here> \*A job was stopped: worktree_tampered\.\*/u);
});
