import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { GOOD } from "../fakes/world.js";
import { startChild, type ChildHandle, type Cleanup } from "../support/child.js";
import { tempFolder } from "../support/files.js";
import { issue, TestNight, type JobEnd } from "../support/night.js";
import { waitUntil } from "../support/wait.js";
import * as check from "./assertions.js";
import type { ChildOptions } from "./crew-child.js";
import { killPoint, type KillPoint, type PlugSignal } from "./kill-points.js";

const CREW = new URL("./crew-child.js", import.meta.url);

export const startCrew = (t: Cleanup, night: TestNight, options: ChildOptions = {}): ChildHandle =>
  startChild(t, CREW, [night.root, JSON.stringify(options)]);

/** A file whose kind of change is `other`, which the autonomy table holds for a person after its pull request opens. */
export const PR_ONLY_FILE = "library/settings_10.txt";

/**
 * One job that merges after its branch is updated with main, one too risky, one that always fails the gate, one whose
 * issue is gone, and one held for a person by policy. The held job's key sorts between the first and the gate failure,
 * so the first job still reaches every kill point first, and the gate failure is still the last job of the round.
 */
export function plugNight(root: string): TestNight {
  const night = new TestNight(root);
  night.world.create([
    { issue: issue(1), script: { ...GOOD, mainMovesWhenOpened: true } },
    { issue: { ...issue(10), file: PR_ONLY_FILE }, script: GOOD },
    { issue: issue(2, "BLOCKER"), script: GOOD },
    { issue: issue(3), script: { ...GOOD, gate: ["ERROR"] } },
    { issue: issue(4), script: { ...GOOD, open: false } },
  ]);
  return night;
}

const ends = (first: Omit<JobEnd, "issue">): JobEnd[] => [
  { issue: "AZ-1", ...first },
  { issue: "AZ-10", state: "HELD_FOR_PERSON", park: null, attempts: 1 },
  { issue: "AZ-2", state: "SKIPPED", park: null, attempts: 0 },
  { issue: "AZ-3", state: "PARKED", park: "attempts_exhausted", attempts: 2 },
  { issue: "AZ-4", state: "SUPERSEDED", park: null, attempts: 0 },
];

/** Waits for the crew to reach the point and kills it there. A crew that exits first fails at once, with its stderr. */
export async function pullPlugAt(
  t: Cleanup,
  night: TestNight,
  point: KillPoint,
  signal: PlugSignal,
  options: ChildOptions = {},
): Promise<void> {
  const before = night.events().length;
  const crew = startCrew(t, night, { ...options, pauseAt: point.name });
  let ended: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
  void crew.exited.then((end) => {
    ended = end;
  });
  await waitUntil(`the crew reaches ${point.name}`, () => ended !== undefined || night.events().slice(before).some(point.matches), 60_000);
  if (ended !== undefined && !night.events().slice(before).some(point.matches)) {
    throw new Error(`The crew exited with code ${ended.code} (signal ${ended.signal}) before it reached ${point.name}.\n${crew.stderr()}`);
  }
  crew.process.kill(signal);
  const { code, signal: endedBy } = await crew.exited;
  if (signal === "SIGKILL") assert.equal(endedBy, "SIGKILL");
  else assert.equal(code, 0, "a closed terminal is a clean stop");
}

export async function runToTheEnd(t: Cleanup, night: TestNight): Promise<void> {
  const { code } = await startCrew(t, night).exited;
  assert.equal(code, 0, "the restarted crew completes the night");
  assert.equal(night.events("crew.stop").at(-1)?.result, "window_closed");
}

export async function pullThePlug(t: TestContext, point: KillPoint, signal: PlugSignal): Promise<void> {
  const night = plugNight(tempFolder(t, "plug"));
  const quarantine = point.name === "state:QUARANTINED";
  if (quarantine) {
    await pullPlugAt(t, night, killPoint("state:FIXING"), "SIGKILL");
    await pullPlugAt(t, night, killPoint("state:FIXING"), "SIGKILL");
  }
  await pullPlugAt(t, night, point, signal);
  await runToTheEnd(t, night);

  const fixerWasKilled = point.name === "state:FIXING" || quarantine;
  const attempts = fixerWasKilled ? 2 : 1;
  check.assertEnds(night, ends({ state: quarantine ? "QUARANTINED" : "MERGED", park: null, attempts }));
  check.assertOneOfEverything(night);
  check.assertNothingRepeated(night);
  check.assertFirstAttempt(night, "AZ-1", fixerWasKilled ? "killed" : "running");
  check.assertLogIsWhole(night);
  check.assertRestarts(night, quarantine ? 3 : 1);
  check.assertResumedAt(night, point.resumesAt[signal]);
  check.assertOneNight(night);
}
