import { join } from "node:path";
import { FakeCodeHost } from "../fakes/code-host.js";
import { FakeWorld, GOOD } from "../fakes/world.js";
import { tempFolder } from "../support/files.js";
import { issue } from "../support/night.js";
import { codeHostContract } from "./code-host.js";

codeHostContract("the fake code host", async (t) => {
  const world = new FakeWorld(join(tempFolder(t, "host"), "world"));
  world.create([{ issue: issue(1), script: GOOD }]);
  const [sha, otherSha] = ["a".repeat(40), "b".repeat(40)];
  world.change(({ commits }) => ({ commits: { ...commits, [sha]: {}, [otherSha]: {} } }));
  return { host: new FakeCodeHost(world), worktree: world.folder, branch: "night-crew/key", sha, otherSha };
});
