import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { OutcomesMemory } from "../../src/omega/outcomes-memory.js";
import { TestNight } from "../support/night.js";

test("omega-memory counts per rule how often the second candidate merged", async (t) => {
  const night = TestNight.with(t, { 1: { approved: [false, true] }, 2: { gate: ["ERROR"] }, 3: {} });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [
    ["MERGED", 2],
    ["PARKED", 2],
    ["MERGED", 1],
  ]);
  // The Planner remembers the outcomes at the start of each round, so a later round has them all.
  const memory = new OutcomesMemory(join(night.folders.state, "outcomes.json"));
  const counts = await memory.secondCandidateByRule(["python:S1481", "python:S0000"]);
  assert.deepEqual(counts.get("python:S1481"), { ran: 2, won: 1 }, "one second candidate merged, one failed, one job needed none");
  assert.deepEqual(counts.get("python:S0000"), { ran: 0, won: 0 });
  const plans = night.events("step.done").filter(({ data }) => data?.["step"] === "plan");
  assert.ok(plans.every(({ data }) => typeof data?.["second_candidate"] === "string"), "each plan line says what the second candidate did");
  assert.equal(plans[0]?.data?.["second_candidate"], "none", "the first night has no outcome yet");
});
