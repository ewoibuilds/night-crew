import assert from "node:assert/strict";
import { test } from "node:test";
import { HANDOFF_REASONS } from "../../src/domain/agent-handoffs.js";
import { TestNight } from "../support/night.js";

const PATTERN = /^[a-z]+>[a-z]+:[a-z_]+$/u;

test("a job that fails the gate and then passes it hands over role by role, with the findings back to the Fixer", async (t) => {
  const night = TestNight.with(t, { 1: { gate: ["ERROR", "OK"] } });
  await night.run();
  assert.deepEqual(night.jobs(), [{ issue: "AZ-1", state: "MERGED", park: null, attempts: 2 }]);
  const [job] = night.withStore((store) => store.jobs.all());
  const lines = night.events("agent.handoff").filter(({ job_id: id }) => id === job?.key);
  const steps = lines.map(({ data }) => `${String(data?.["from"])}>${String(data?.["to"])}:${String(data?.["reason"])}`);
  assert.deepEqual(steps, [
    "planner>supervisor:planned",
    "supervisor>fixer:attempt_started",
    "fixer>verifier:candidate_ready",
    "verifier>breaker:checks_passed",
    "breaker>supervisor:behaviour_held",
    "supervisor>verifier:pushed",
    "verifier>reviewer:gate_failed",
    "reviewer>supervisor:failure_passed_on",
    "supervisor>fixer:findings_returned",
    "fixer>verifier:candidate_ready",
    "verifier>breaker:checks_passed",
    "breaker>supervisor:behaviour_held",
    "supervisor>verifier:pushed",
    "verifier>reviewer:gate_passed",
    "reviewer>supervisor:approved",
    "supervisor>verifier:ready_for_gate",
    "verifier>supervisor:gate_passed",
    "supervisor>verifier:branch_ready",
    "verifier>supervisor:merge_ready",
  ]);
  for (const line of lines) {
    assert.match(`${String(line.data?.["from"])}>${String(line.data?.["to"])}:${line.result}`, PATTERN, "fixed codes only");
    assert.ok((HANDOFF_REASONS as readonly string[]).includes(line.result), line.result);
    assert.equal(line.agent, line.data?.["from"], "the line is written for the role that hands over");
  }
  const attempts = night.withStore((store) => store.attempts.ofJob(job?.key ?? "").map(({ id }) => id));
  assert.equal(attempts.length, 2);
  const ids = lines.map(({ data }) => data?.["attempt_id"]);
  assert.equal(ids[0], null, "the Planner hands over before any attempt");
  assert.deepEqual(new Set(ids.slice(1, 8)), new Set([attempts[0]]), "attempt 1 until its findings go back");
  assert.deepEqual(new Set(ids.slice(8)), new Set([attempts[1]]), "attempt 2 from the hand back on");
  const deliveries = lines.map(({ data }) => data?.["delivery"]);
  assert.equal(new Set(deliveries).size, deliveries.length, "one line per delivery");
});

test("each round's scout and plan are handed over once, with the round", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await night.run();
  const rounds = night.events("round.start").length;
  const nightLines = night.events("agent.handoff").filter(({ job_id: id }) => id === null || id === undefined);
  assert.equal(nightLines.length, 2 * rounds);
  assert.deepEqual(
    nightLines.slice(0, 2).map(({ data }) => [data?.["from"], data?.["to"], data?.["reason"], data?.["round"]]),
    [
      ["supervisor", "scout", "round_started", 1],
      ["scout", "planner", "issues_found", 1],
    ],
  );
});
