import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TestNight } from "../support/night.js";

const LINE = /^- Attempt 1 \(commit ([0-9a-f]{7})\) failed the SonarQube gate; attempt 2 fixed it\.$/mu;

test("a pull request whose first attempt failed the gate says so on its card, in the handoff comment and in the report", async (t) => {
  const night = TestNight.with(t, { 1: { gate: ["ERROR", "OK"] } });
  await night.run();
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
  const [job] = night.withStore((store) => store.jobs.all());
  const decided = night.events("step.done").find(({ job_id: id, data }) => id === job?.key && data?.["step"] === "decide" && data["candidate"] === 1);
  const failedSha = String(decided?.data?.["candidate_sha"]);
  assert.match(failedSha, /^[0-9a-f]{40}$/u, "the decide line keeps the failed candidate's commit");

  const { pullRequests, comments } = night.world.state;
  const body = pullRequests[0]?.body ?? "";
  assert.equal(LINE.exec(body)?.[1], failedSha.slice(0, 7), body);
  assert.equal(body.match(new RegExp(LINE.source, "gmu"))?.length, 1, "one line on the card");
  const review = Object.values(comments ?? {}).flat().map((comment) => JSON.stringify(comment)).find((text) => text.includes("kind=review")) ?? "";
  assert.ok(review.includes(`Attempt 1 (commit ${failedSha.slice(0, 7)}) failed the SonarQube gate; attempt 2 fixed it.`), review);

  const [first] = night.events();
  const report = readFileSync(join(night.folders.runs, first?.time.slice(0, 10) ?? "", `morning-report-${first?.run_id ?? ""}.md`), "utf8");
  const done = report.slice(report.indexOf("## 3."), report.indexOf("## 4."));
  assert.ok(done.includes(`Attempt 1 (commit ${failedSha.slice(0, 7)}) failed the SonarQube gate; attempt 2 fixed it.`), done);
});
