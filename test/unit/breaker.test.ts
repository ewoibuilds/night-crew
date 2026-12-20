import assert from "node:assert/strict";
import { test } from "node:test";
import type { BehaviourCheck, BehaviourOutcome } from "../../src/adapters/types.js";
import { behaviourWords, brokenReason, namedTests, safeTestId, testsOfBrokenReason } from "../../src/domain/behaviour.js";
import { pullRequestBody, reasonWords } from "../../src/domain/decision-card.js";
import { createMask } from "../../src/runlog/mask.js";
import { CARD_FACTS } from "../support/card.js";
import { TestNight } from "../support/night.js";

const NOT_HELD = /\| Behaviour proof \| (?:not run|not covered|failed) \|/;
const body = (behaviour: (typeof CARD_FACTS)["behaviour"]): string => pullRequestBody({ ...CARD_FACTS, behaviour }, createMask());

/** A behaviour check that gives these outcomes in turn, the last one again and again. */
function scripted(...outcomes: BehaviourOutcome[]): BehaviourCheck {
  let call = 0;
  return { compare: async () => outcomes[Math.min(call++, outcomes.length - 1)] ?? { verdict: "not_run", notes: "" } };
}

test("only held is a behaviour proof; every other verdict is named in the pull request, and only broken stops a merge", () => {
  assert.match(body("held"), /\n\| Behaviour proof \| held \| the base's tests pass against the change and ran the changed lines \|\n/);
  assert.doesNotMatch(body("held"), NOT_HELD);
  for (const [verdict, words] of [["not_run", "not run"], ["not_covered", "not covered"], [null, "not run"]] as const) {
    assert.match(body(verdict), new RegExp(`\\n\\| Behaviour proof \\| ${words} \\| [^|]*; only broken stops a merge \\|\\n`));
  }
  assert.match(pullRequestBody({ ...CARD_FACTS, behaviourMs: 12_300 }, createMask()), /\| Behaviour proof \| held \| [^|]*changed lines; 12\.3 s \|/);
  assert.equal(behaviourWords("something new"), "not run", "an unknown verdict is never read as held");
});

test("a broken reason names at most 5 test ids, each filtered to safe characters and cut to 160", () => {
  assert.equal(safeTestId("tests/test_a.py::TestX::test_y[1-2] <b>&\"x\""), "tests/test_a.py::TestX::test_y[1-2]bx");
  assert.equal(safeTestId("a".repeat(400)).length, 160);
  const ids = ["t::a", "t::b", "t::c", "t::d", "t::e", "t::f", "t::a", "$$$"];
  assert.deepEqual(namedTests(ids), ["t::a", "t::b", "t::c", "t::d", "t::e"]);
  const reason = brokenReason(["tests/test_core.py::test_value[1]", "evil`id <script>"]);
  assert.equal(reason, "the candidate behaves differently; base tests that now fail: tests/test_core.py::test_value[1], evilidscript");
  assert.deepEqual(testsOfBrokenReason(reason), ["tests/test_core.py::test_value[1]", "evilidscript"]);
  assert.equal(testsOfBrokenReason("the candidate behaves differently; base tests that now fail: a`b"), undefined, "a reason the crew did not write is not read");
  const mask = createMask();
  assert.equal(
    reasonWords({ number: 1, status: "failed", detail: reason, findingSources: ["breaker"] }, mask),
    "the candidate behaves differently: base tests `tests/test_core.py::test_value[1]`, `evilidscript` passed on the base and failed on it",
  );
  assert.equal(reasonWords({ number: 1, status: "failed", detail: "the candidate behaves differently", findingSources: [] }, mask), "the candidate behaves differently");
});

test("a behaviour check that did not run never blocks a merge, and says not run in the report and the pull request", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  night.adapters = { ...night.adapters, behaviour: scripted({ verdict: "not_run", notes: "run B timed out after 600 s" }) };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  const [pr] = night.world.state.pullRequests;
  assert.match(pr?.body ?? "", /\n\| Behaviour proof \| not run \| run B timed out after 600 s; only broken stops a merge; \d+\.\d s \|\n/);
  const report = night.report();
  assert.match(report, /merged in pull request 1 at [^\n]*; behaviour check: not run/);
  assert.match(report, /Behaviour check: 0 held, 0 broken, 0 not covered, 1 not run\./);
  assert.doesNotMatch(report, /behaviour check: held/);
  night.withStore((store) => assert.equal(store.jobs.all()[0]?.behaviour, "not_run"));
  const [step] = night.events("step.done").filter(({ data }) => data?.["step"] === "break");
  assert.equal(step?.data?.["checks"], "behaviour", "the Breaker's time goes into the check timings");
  assert.match(String(step?.data?.["check_ms"]), /^\d+$/u);
});

test("a held behaviour check is a proof, and a broken one fails the attempt", async (t) => {
  const night = TestNight.with(t, { 1: { sameBehaviour: [false, true] } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [["MERGED", 2]]);
  assert.doesNotMatch(night.world.state.pullRequests[0]?.body ?? "", NOT_HELD);
  assert.match(night.world.state.pullRequests[0]?.body ?? "", /\| Behaviour proof \| held \|/);
  assert.match(night.report(), /Behaviour check: 1 held, 0 broken, 0 not covered, 0 not run\./);
});

test("a broken verdict fails the attempt with the tests that now fail, on the decision card and in the report", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const broken: BehaviourOutcome = {
    verdict: "broken",
    notes: "1 base test that passed on the base fails on the change: tests/test_core.py::test_value[1].",
    failedTests: ["tests/test_core.py::test_value[1]"],
  };
  night.adapters = { ...night.adapters, behaviour: scripted(broken, { verdict: "held", notes: "ran 1 of 1 changed library line." }) };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [["MERGED", 2]]);
  const card = night.world.state.pullRequests[0]?.body ?? "";
  assert.match(card, /Candidate 1 failed because the candidate behaves differently: base test `tests\/test_core\.py::test_value\[1\]` passed on the base and failed on it;/);
  const report = night.report();
  assert.match(report, /candidate 1 failed because the candidate behaves differently; base tests that now fail: tests\/test\\_core\.py::test\\_value/);
  assert.match(report, /Breaker: ran the base's tests against the change for 2 candidates; 1 broke a base test that passed before, and failed\./);
  night.withStore((store) => {
    const [first] = store.attempts.ofJob(store.jobs.all()[0]?.key ?? "");
    assert.equal(first?.status, "failed");
    assert.deepEqual(store.findings.ofAttempt(first?.id ?? "").map(({ source, text }) => [source, text]), [["breaker", broken.notes]]);
  });
});

test("a change to no library code passes as not covered and says so", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  night.adapters = {
    ...night.adapters,
    behaviour: scripted({ verdict: "not_covered", notes: "no library code changed: the change touches only tests", noLibraryChange: true }),
  };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  const [step] = night.events("step.done").filter(({ data }) => data?.["step"] === "break");
  assert.equal(step?.data?.["note"], "no library code changed, so there is no behaviour proof");
  assert.equal(step?.data?.["behaviour"], "not_covered");
});
