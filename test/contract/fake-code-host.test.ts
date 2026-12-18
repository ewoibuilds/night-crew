import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AttemptContext } from "../../src/adapters/types.js";
import { FakeCodeHost } from "../fakes/code-host.js";
import { FakeWorld, GOOD } from "../fakes/world.js";
import { tempFolder } from "../support/files.js";
import { issue } from "../support/night.js";
import { CODE_HOST_RULES, type CodeHostCase } from "./code-host.js";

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
  return { host: new FakeCodeHost(world), context, branch: "nightcrew/key/attempt-1", sha, otherSha };
}

for (const { name, check } of CODE_HOST_RULES) {
  test(`the fake code host: ${name}`, (t) => check(createCase(t)));
}
