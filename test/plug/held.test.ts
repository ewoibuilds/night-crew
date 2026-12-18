import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { describe, test, type TestContext } from "node:test";
import { holdMergesFile } from "../../src/process/hold-merges.js";
import { GOOD } from "../fakes/world.js";
import * as check from "../harness/assertions.js";
import { killPoint, type PlugSignal } from "../harness/kill-points.js";
import { pullPlugAt, runToTheEnd } from "../harness/pull-the-plug.js";
import { tempFolder } from "../support/files.js";
import { issue, TestNight } from "../support/night.js";

const HELD = killPoint("state:HELD_FOR_PERSON");

/**
 * One job held for a person: by policy, in a file of kind `other`, or by the merge switch, on a library file. A second
 * job follows it, so the restart picks up at that job's lease, as the kill point says.
 */
function heldNight(t: TestContext, by: "policy" | "switch"): TestNight {
  const night = new TestNight(tempFolder(t, "plug"));
  const file = by === "policy" ? "library/settings_1.txt" : "library/module_1.py";
  night.world.create([
    { issue: { ...issue(1), file }, script: GOOD },
    { issue: issue(2), script: GOOD },
  ]);
  if (by === "switch") {
    mkdirSync(night.folders.state, { recursive: true });
    writeFileSync(holdMergesFile(night.folders.state), "");
  }
  return night;
}

const heldJob = (night: TestNight) =>
  night.withStore((store) =>
    store.jobs.all().filter(({ issueKey }) => issueKey === "AZ-1").map((job) => ({
      state: job.state,
      heldBy: job.heldBy,
      mergeIntents: store.intents.ofJob(job.key, "merge").length,
      updateIntents: store.intents.ofJob(job.key, "update_branch").length,
    })),
  );

for (const signal of ["SIGKILL", "SIGHUP"] as const satisfies readonly PlugSignal[]) {
  describe(`the crew killed with ${signal} right after a job is held for a person`, { concurrency: 2 }, () => {
    for (const by of ["policy", "switch"] as const) {
      test(`held by ${by}: after the restart it stays held, nothing merges and no merge intent is written`, async (t) => {
        const night = heldNight(t, by);
        await pullPlugAt(t, night, HELD, signal);
        // The switch is turned off while the crew is down: a job already held stays held, and the next one merges.
        if (by === "switch") rmSync(holdMergesFile(night.folders.state));
        await runToTheEnd(t, night);
        assert.deepEqual(night.jobs(), [
          { issue: "AZ-1", state: "HELD_FOR_PERSON", park: null, attempts: 1 },
          { issue: "AZ-2", state: "MERGED", park: null, attempts: 1 },
        ]);
        assert.deepEqual(heldJob(night), [{ state: "HELD_FOR_PERSON", heldBy: by, mergeIntents: 0, updateIntents: 0 }]);
        assert.equal(night.world.calls("merge").length, 1, "only the second job merges");
        const statuses = night.world.state.pullRequests.map(({ status }) => status);
        assert.equal(statuses[0], "open", "the crew never closes a held pull request");
        assert.equal(night.events("job.state").filter(({ data }) => data?.["state"] === "HELD_FOR_PERSON").length, 1, "held once");
        check.assertOneOfEverything(night);
        check.assertNothingRepeated(night);
        check.assertLogIsWhole(night);
        check.assertRestarts(night, 1);
        check.assertResumedAt(night, HELD.resumesAt[signal]);
      });
    }
  });
}
