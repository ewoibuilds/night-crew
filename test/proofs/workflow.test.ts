import assert from "node:assert/strict";
import { before, test } from "node:test";
import { disableTelemetry } from "../../src/config/telemetry.js";
import { killHard, startChild } from "../support/child.js";
import { tempFolder } from "../support/files.js";
import { waitUntil } from "../support/wait.js";
import {
  buildProbe,
  callsOf,
  loopingSteps,
  loopPass,
  LOOP_EDGE_ID,
  readCheckpoint,
  saveCheckpoint,
  STEP_INPUT,
  twoSteps,
} from "./probe-workflow.js";

const PROBE = new URL("./probe-workflow.js", import.meta.url);

before(() => disableTelemetry());

test("a workflow killed in its second step resumes there", async (t) => {
  const folder = tempFolder(t, "two-step");
  const child = startChild(t, PROBE, ["two-step", folder]);
  await waitUntil("the second step runs", () => callsOf(folder, "second") === 1);
  await killHard(child);

  const { workflow, runner } = twoSteps(folder, false);
  const resumed = await runner.resume(workflow, { input: STEP_INPUT }, { checkpoint: readCheckpoint(folder) });

  assert.equal(resumed.status, "succeeded");
  assert.equal(callsOf(folder, "first"), 1);
  assert.equal(callsOf(folder, "second"), 2);
});

test("an agent step fails when its tool fails, and the next step does not start", async (t) => {
  const folder = tempFolder(t, "tool-failure");
  const { workflow, runner } = buildProbe({
    folder,
    steps: {
      first: () => {
        throw new Error("the tool broke");
      },
      second: () => ({ done: true }),
    },
  });
  const result = await runner.run(workflow, { input: STEP_INPUT });

  assert.equal(result.status, "failed");
  assert.match(result.steps.find((step) => step.nodeId === "first")?.error ?? "", /the tool broke/);
  assert.equal(readCheckpoint(folder).phase, "failed");
  assert.equal(callsOf(folder, "first"), 1);
  assert.equal(callsOf(folder, "second"), 0);
});

test("a kill in the second pass of a loop resumes in that pass with its counter intact", async (t) => {
  const folder = tempFolder(t, "loop");
  const child = startChild(t, PROBE, ["loop", folder]);
  await waitUntil("the second pass runs", () => callsOf(folder, "work") === 2);
  await killHard(child);
  const checkpoint = readCheckpoint(folder);
  assert.equal(loopPass(checkpoint), 2);
  assert.deepEqual(checkpoint.nextNodeIds, ["work"]);

  const passes: unknown[] = [];
  const save = saveCheckpoint(folder);
  const { workflow, runner } = loopingSteps(folder, 0, (event) => {
    save(event);
    if (event.kind === "workflow.step.started" && event.nodeId === "work") {
      passes.push(event.loopPasses?.find((pass) => pass.edgeId === LOOP_EDGE_ID)?.pass);
    }
  });
  const resumed = await runner.resume(workflow, { input: STEP_INPUT }, { checkpoint });

  assert.equal(resumed.status, "succeeded");
  assert.deepEqual(passes, [2, 3]);
  assert.equal(callsOf(folder, "begin"), 3);
  assert.equal(callsOf(folder, "decide"), 3);
});

test("a checkpoint that cannot be saved stops the run before the next step", async (t) => {
  const folder = tempFolder(t, "checkpoint-failure");
  const { workflow, runner } = buildProbe({
    folder,
    steps: { first: () => ({ done: true }), second: () => ({ done: true }) },
    onEvent: (event) => {
      const finished = event.checkpoint?.completedNodeIds.includes("first") === true;
      if (event.kind === "workflow.checkpointed" && finished) throw new Error("the disk is full");
    },
  });
  const status = await runner.run(workflow, { input: STEP_INPUT }).then(
    (result) => result.status,
    (error: unknown) => {
      assert.match(String(error), /the disk is full/);
      return "rejected";
    },
  );

  assert.ok(status === "rejected" || status === "failed", `the run ended as ${status}`);
  assert.equal(callsOf(folder, "first"), 1);
  assert.equal(callsOf(folder, "second"), 0);
});
