import assert from "node:assert/strict";
import { test } from "node:test";
import * as check from "../harness/assertions.js";
import { killPoint } from "../harness/kill-points.js";
import { plugNight, pullPlugAt, runToTheEnd } from "../harness/pull-the-plug.js";
import { tempFolder } from "../support/files.js";

const HANDED = killPoint("handoff:candidate_ready");

for (const signal of ["SIGKILL", "SIGHUP"] as const) {
  test(`a crew stopped with ${signal} just after the Fixer hands on its candidate writes no handoff twice`, async (t) => {
    const night = plugNight(tempFolder(t, "plug"));
    await pullPlugAt(t, night, HANDED, signal);
    const before = night.events("agent.handoff").map(({ data }) => data?.["delivery"]);
    assert.ok(before.length > 0);

    await runToTheEnd(t, night);
    check.assertResumedAt(night, HANDED.resumesAt[signal]);
    check.assertRestarts(night, 1);
    check.assertLogIsWhole(night);
    check.assertNothingRepeated(night);

    const after = night.events("agent.handoff");
    const deliveries = after.map(({ data }) => data?.["delivery"]);
    assert.deepEqual(deliveries.slice(0, before.length), before, "the lines before the stop are kept as they were");
    const first = night.withStore((store) => store.jobs.all().find((job) => job.issueKey === "AZ-1"));
    const reasons = after.filter(({ job_id: id }) => id === first?.key).map(({ result }) => result);
    assert.equal(reasons.filter((reason) => reason === "candidate_ready").length, 1, "one candidate, handed on once");
    assert.deepEqual(reasons.slice(0, 3), ["planned", "attempt_started", "candidate_ready"]);
    assert.equal(reasons.at(-1), "merge_ready");
  });
}
