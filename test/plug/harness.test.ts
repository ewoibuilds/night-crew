import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { killPoint } from "../harness/kill-points.js";
import { plugNight, pullPlugAt } from "../harness/pull-the-plug.js";
import { tempFolder } from "../support/files.js";

test("the plug harness fails at once with the crew's error when the crew dies before the kill point", async (t) => {
  const night = plugNight(tempFolder(t, "plug"));
  const started = performance.now();
  await assert.rejects(pullPlugAt(t, night, killPoint("state:VERIFYING"), "SIGKILL", { throwAt: "round:start:1" }), (error: Error) => {
    assert.match(error.message, /^The crew exited with code 4 \(signal null\) before it reached state:VERIFYING\.\n/);
    assert.match(error.message, /Night Crew stopped on an unexpected error/);
    return true;
  });
  assert.ok(performance.now() - started < 10_000, "no 60 second wait for a point the crew can no longer reach");
});
