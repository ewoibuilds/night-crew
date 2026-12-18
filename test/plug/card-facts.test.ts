import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTOMERGE_CLOSING } from "../../src/domain/decision-card.js";
import { GOOD } from "../fakes/world.js";
import * as check from "../harness/assertions.js";
import { killPoint } from "../harness/kill-points.js";
import { pullPlugAt, runToTheEnd } from "../harness/pull-the-plug.js";
import { tempFolder } from "../support/files.js";
import { issue, TestNight } from "../support/night.js";

/** An existing kill point: `verify` and `gate` are saved, `open_pr` has not run. No new edge or kill point is added. */
const GATE_OK = killPoint("state:GATE_OK");

test("a crew killed with SIGKILL after verify and gate opens its pull request on resume with every fact in its card", async (t) => {
  const night = new TestNight(tempFolder(t, "plug"));
  night.world.create([{ issue: issue(1), script: GOOD }]);
  await pullPlugAt(t, night, GATE_OK, "SIGKILL");
  assert.equal(night.world.state.pullRequests.length, 0, "killed before the pull request opened");
  await runToTheEnd(t, night);
  check.assertResumedAt(night, GATE_OK.resumesAt.SIGKILL);
  check.assertRestarts(night, 1);

  const [pull] = night.world.state.pullRequests;
  assert.ok(pull !== undefined);
  const body = pull.body ?? "";
  assert.doesNotMatch(body, /not recorded/, body);
  const checks = body.split("\n").filter((line) => line.startsWith("| Check "));
  assert.ok(checks.length > 0, body);
  for (const row of checks) assert.match(row, /^\| Check [^|]+ \| passed \| \d+\.\d s \|$/u, row);
  assert.match(body, /\n\| Guards \| passed \| one file changed, \d+ lines?, no suppression \|\n/);
  const gate = /\n\| SonarQube gate \| passed \| OK, read on ([0-9a-f]{7}) \|\n/.exec(body);
  assert.equal(gate?.[1], pull.headSha.slice(0, 7), "the gate row is on the head of the pull request");
  assert.ok(body.split("\n").includes(AUTOMERGE_CLOSING));
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 1 }]);
});
