import assert from "node:assert/strict";
import { test } from "node:test";
import * as check from "../harness/assertions.js";
import { killPoint } from "../harness/kill-points.js";
import { plugNight, pullPlugAt, startCrew } from "../harness/pull-the-plug.js";
import { tempFolder } from "../support/files.js";

const RANKED = killPoint("plan:ranked:1");

const issueOf = (key: unknown): string => String(key).slice(0, String(key).indexOf("."));

test("a crew killed with SIGKILL after the round's ranking is saved reuses it on resume and never asks the model again", async (t) => {
  const night = plugNight(tempFolder(t, "plug"));
  await pullPlugAt(t, night, RANKED, "SIGKILL", { planner: "reverse" });
  assert.deepEqual(night.world.calls("planner"), [{ name: "planner", subject: "round 1" }]);
  assert.ok(
    night.jobs().every(({ state }) => state === "DISCOVERED"),
    "killed after the ranking was saved and before any job of the round was planned",
  );

  const { code } = await startCrew(t, night, { planner: "reverse" }).exited;
  assert.equal(code, 0, "the restarted crew completes the night");
  check.assertResumedAt(night, RANKED.resumesAt.SIGKILL);
  check.assertRestarts(night, 1);
  check.assertLogIsWhole(night);
  check.assertNothingRepeated(night);

  const asked = night.world.calls("planner").map(({ subject }) => subject);
  assert.equal(asked.filter((subject) => subject === "round 1").length, 1, "round 1 was ranked once, before the kill");
  const lines = night.events("planner.rank");
  assert.equal(lines.filter(({ data }) => data?.["round"] === 1).length, 1, "one planner.rank line for round 1");
  assert.equal(lines.length, night.events("round.start").length, "one planner.rank line per round");
  const [first] = lines;
  assert.equal(first?.result, "model");
  // The fake ranks the candidates last first: the rules give AZ-1, AZ-10, AZ-3, and AZ-4's issue is gone.
  assert.deepEqual(String(first?.data?.["picked"]).split(",").map(issueOf), ["AZ-3", "AZ-10", "AZ-1"]);
  const leased = night.events("job.state").filter(({ data }) => data?.["state"] === "LEASED" && data["from"] === "PLANNED");
  assert.deepEqual(leased.slice(0, 3).map(({ job_id: job }) => issueOf(job)), ["AZ-3", "AZ-10", "AZ-1"], "the resumed round runs in the saved order");
});
