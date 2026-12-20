import assert from "node:assert/strict";
import { test } from "node:test";
import { isActive, isTerminal, JOB_STATES, type JobState } from "../../src/domain/states.js";
import { NEXT_STEPS } from "../../src/domain/steps.js";
import { assertTransition, TRANSITIONS, UnknownTransitionError } from "../../src/domain/transitions.js";
import { AT, JOB_KEY, storeWithJob } from "../support/store.js";

const ALLOWED = `
DISCOVERED > PLANNED SKIPPED SUPERSEDED
PLANNED > LEASED SKIPPED SUPERSEDED PARKED
LEASED > LEASED WORKTREE_READY SUPERSEDED PARKED QUARANTINED
WORKTREE_READY > LEASED FIXING SUPERSEDED PARKED QUARANTINED
FIXING > FIXING CANDIDATE PLANNED PARKED QUARANTINED
CANDIDATE > VERIFYING FIXING PARKED QUARANTINED
VERIFYING > BREAKING FIXING PARKED QUARANTINED
BREAKING > ANALYSING FIXING PARKED QUARANTINED
ANALYSING > REVIEWING FIXING SUPERSEDED PARKED QUARANTINED
REVIEWING > GATE_OK FIXING PLANNED PARKED QUARANTINED
GATE_OK > PR_OPEN SUPERSEDED PARKED QUARANTINED
PR_OPEN > MERGED HELD_FOR_PERSON PARKED QUARANTINED
PARKED > MERGED
`;

/** The one way out of a finished state: a merge whose call got no clear answer, which GitHub later shows as done. */
const LATE_MERGE: JobState = "PARKED";

const expected = new Map(
  ALLOWED.trim()
    .split("\n")
    .map((line) => line.split(" > "))
    .map(([from, to]) => [from, new Set(to?.split(" "))]),
);

for (const from of JOB_STATES) {
  test(`${from} moves only where the lifecycle allows`, () => {
    for (const to of JOB_STATES) {
      const attempt = () => assertTransition("job", from, to);
      if (expected.get(from)?.has(to) === true) assert.doesNotThrow(attempt, `${from} -> ${to}`);
      else assert.throws(attempt, UnknownTransitionError, `${from} -> ${to}`);
    }
  });
}

test("finished states lead nowhere, and only working states can be resumed from a checkpoint", () => {
  for (const state of JOB_STATES) {
    assert.equal(TRANSITIONS[state].length === 0, isTerminal(state) && state !== LATE_MERGE, state);
    assert.equal(NEXT_STEPS[state] !== undefined, isActive(state), state);
  }
});

test("a refused transition changes nothing in the database", (t) => {
  const store = storeWithJob(t);
  const to: JobState = "MERGED";
  assert.throws(
    () =>
      store.transaction(() =>
        store.jobs.apply({ jobKey: JOB_KEY, generation: 1, to, actor: "supervisor", reason: "test", at: AT }),
      ),
    /UNKNOWN transition DISCOVERED -> MERGED/,
  );
  const job = store.jobs.require(JOB_KEY);
  assert.equal(job.state, "DISCOVERED");
  assert.equal(job.generation, 1);
});
