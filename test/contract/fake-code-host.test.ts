import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AttemptContext } from "../../src/adapters/types.js";
import { FakeCodeHost } from "../fakes/code-host.js";
import { FakeWorld, GOOD } from "../fakes/world.js";
import { ManualClock } from "../support/clock.js";
import { tempFolder } from "../support/files.js";
import { issue } from "../support/night.js";
import { CODE_HOST_RULES, CODE_HOST_UPDATE_RULES, type CodeHostCase, type UpdateCase } from "./code-host.js";

function createCase(t: TestContext): CodeHostCase {
  const world = new FakeWorld(join(tempFolder(t, "host"), "world"));
  world.create([{ issue: issue(1), script: GOOD }]);
  const [sha, otherSha] = ["a".repeat(40), "b".repeat(40)];
  world.change(({ commits }) => ({ commits: { ...commits, [sha]: {}, [otherSha]: {} } }));
  const context: AttemptContext = {
    jobKey: "key",
    attemptId: "attempt",
    worktree: world.folder,
    signal: new AbortController().signal,
    run: async () => {
      throw new Error("The fake code host runs no command.");
    },
  };
  return { host: new FakeCodeHost(world, new ManualClock()), context, branch: "nightcrew/key/attempt-1", sha, otherSha };
}

for (const { name, check } of CODE_HOST_RULES) {
  test(`the fake code host: ${name}`, (t) => check(createCase(t)));
}

function createUpdateCase(t: TestContext): UpdateCase {
  const given = createCase(t);
  const world = new FakeWorld(given.context.worktree);
  return {
    ...given,
    moveMain: async () => world.commitOnMain((files) => ({ ...files, "other.py": "# moved\n" })),
    addCheckRun: (sha, run) => world.change(({ checks }) => ({ checks: { ...checks, [sha]: [[...(checks?.[sha]?.[0] ?? []), run]] } })),
    requireUpToDate: () => world.change(() => ({ requireUpToDate: true })),
    parentsOf: async (sha) => world.parentsOf(sha),
  };
}

for (const { name, check } of CODE_HOST_UPDATE_RULES) {
  test(`the fake code host: ${name}`, (t) => check(createUpdateCase(t)));
}
