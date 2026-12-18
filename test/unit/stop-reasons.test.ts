import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TirionResult } from "../../src/adapters/tirion-result.js";
import type { Builder } from "../../src/adapters/types.js";
import { STOP_EXIT_CODES } from "../../src/domain/stop-reasons.js";
import { StopControl } from "../../src/process/stop-control.js";
import { crash } from "../support/crash.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";
import { waitUntil } from "../support/wait.js";

function reportOf(night: TestNight): string {
  const date = night.events()[0]?.time.slice(0, 10) ?? "";
  return readFileSync(join(night.folders.runs, date, "morning-report.md"), "utf8");
}

function endBuilderWith(
  night: TestNight,
  exitCodes: readonly number[],
  touch = false,
  ending: Pick<TirionResult, "classification" | "finalText"> = { classification: "unknown", finalText: "" },
): string[] {
  const calls: string[] = [];
  const real: Builder = night.adapters.builder;
  const fix: Builder["fix"] = async (context, brief): Promise<TirionResult> => {
    const exitCode = exitCodes[calls.length] ?? 0;
    calls.push(context.attemptId);
    if (exitCode === 0) return real.fix(context, brief);
    if (touch) appendFileSync(join(context.worktree, "library/module_1.py"), "half = 1\n");
    return { exitCode, sessionId: "", tokens: 10, ...ending };
  };
  night.adapters = { ...night.adapters, builder: { fix } };
  return calls;
}

test("every stop reason has the exit code of the design", () => {
  assert.deepEqual(STOP_EXIT_CODES, {
    window_closed: 0,
    operator_stop: 0,
    preflight_failed: 2,
    circuit_open: 3,
    crash_loop: 3,
    fatal: 4,
  });
});

test("a second supervisor stops at once and leaves the log alone", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  let second: string | undefined;
  let linesBefore = 0;
  const hooks = {
    reached: async (point: string) => {
      if (point !== "state:LEASED") return;
      linesBefore = night.events().length;
      second = await night.run();
      assert.equal(night.events().length, linesBefore);
    },
  };
  assert.equal(await night.run({ hooks }), "window_closed");
  assert.equal(second, "preflight_failed");
  assert.ok(linesBefore > 0);
});

test("the kill switch finishes the current step, and the night goes on when it is removed", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const file = join(night.folders.state, "STOP");
  const stop = new StopControl();
  const hooks = {
    reached: async (point: string) => {
      if (point !== "state:CANDIDATE") return;
      writeFileSync(file, "");
      await waitUntil("the kill switch is noticed", () => stop.drain.aborted);
    },
  };
  assert.equal(await night.run({ hooks, stop }), "operator_stop");
  assert.equal(night.jobs()[0]?.state, "CANDIDATE");
  assert.match(reportOf(night), /Last stop: operator\\_stop/);
  rmSync(file);
  assert.equal(await night.run(), "window_closed");
  assert.equal(night.jobs()[0]?.state, "MERGED");
  assert.match(reportOf(night), /stopped at \d\d:\d\d \S+, picked up at \d\d:\d\d \S+ from step 5 of 15 \(fingerprint\)/);
});

test("a failed preflight starts no work", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  assert.equal(await night.run({ preflight: () => ["the disk is full"] }), "preflight_failed");
  assert.deepEqual(night.world.calls(), []);
  assert.match(reportOf(night), /the disk is full/);
});

test("a used Fixer budget starts no new job, the night ends at its window, and a later night takes the rest", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  assert.equal(await night.run({ limits: { ...FAST_LIMITS, perNight: { ...FAST_LIMITS.perNight, fixerRuns: 1 } } }), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "PLANNED"]);
  assert.match(String(night.events("crew.stop").at(-1)?.data?.["note"]), /used up: all 1 Fixer runs at \d{4}-/);
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "MERGED"]);
});

test("the night ends when its window closes", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const stop = new StopControl();
  const hooks = { reached: () => waitUntil("the window closes", () => stop.drain.aborted) };
  assert.equal(await night.run({ limits: { ...FAST_LIMITS, nightWindowMs: 300 }, stop, hooks }), "window_closed");
});

test("three jobs in a row without a gate answer open the circuit", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {}, 3: {}, 4: {} });
  night.adapters = { ...night.adapters, gate: { ...night.adapters.gate, read: async () => undefined } };
  assert.equal(await night.run(), "circuit_open");
  assert.deepEqual(night.jobs().map(({ park }) => park), ["gate_unavailable", "gate_unavailable", "gate_unavailable", null]);
});

test("an issue list that never answers ends the night only when its window closes", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const openIssues = async (): Promise<never> => {
    throw new Error("503");
  };
  night.adapters = { ...night.adapters, issues: { ...night.adapters.issues, openIssues } };
  assert.equal(await night.run(), "window_closed");
  const waits = night.events("scout.wait");
  assert.ok(waits.length >= 5, `the scout kept trying: ${waits.length} waits`);
  assert.match(String(waits[0]?.data?.["error"]), /No usable answer about the open issues: 503/);
  assert.doesNotMatch(reportOf(night), /circuit_open/);
});

test("three crashes in a row without a checkpoint are a crash loop", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  for (let start = 0; start < 3; start += 1) {
    const preflight = (): string[] => {
      throw new Error("a bug");
    };
    assert.equal(await night.run({ preflight }), "fatal");
  }
  assert.equal(await night.run(), "crash_loop");
  assert.equal(await night.run(), "window_closed");
});

test("two crashes on the same job quarantine it, and the next job runs", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  await crash(night, "state:VERIFYING");
  await crash(night, "state:BREAKING");
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["QUARANTINED", "MERGED"]);
});

test("a merge that happened is recorded, also after a second crash", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await crash(night, "state:VERIFYING");
  await crash(night, "effect:merge");
  assert.equal(await night.run(), "window_closed");
  assert.equal(night.jobs()[0]?.state, "MERGED");
  assert.equal(night.world.state.pullRequests[0]?.merges, 1);
});

for (const exitCode of [2, 3]) {
  test(`Tirion exit code ${exitCode} is a bug in the crew and stops it`, async (t) => {
    const night = TestNight.with(t, { 1: {} });
    endBuilderWith(night, [exitCode]);
    assert.equal(await night.run(), "fatal");
    assert.match(reportOf(night), new RegExp(`exit code ${exitCode}`));
  });
}

test("a Tirion permission failure stops the night as fatal with its reason, and uses one attempt only", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const calls = endBuilderWith(night, [1, 1, 1, 1], false, { classification: "permission_fail", finalText: "asked to run a command" });
  assert.equal(await night.run(), "fatal");
  assert.equal(calls.length, 1);
  const stop = night.events("crew.stop").at(-1);
  assert.match(JSON.stringify(stop?.data), /permission_fail\): asked to run a command/);
  assert.deepEqual(night.jobs().map(({ issue, attempts }) => [issue, attempts]), [["AZ-1", 1], ["AZ-2", 0]]);
});

test("Tirion's budget cap parks the job, keeps its attempts and starts no new Fixer run tonight", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const calls = endBuilderWith(night, [1], false, { classification: "budget_cap", finalText: "" });
  assert.equal(await night.run(), "window_closed");
  assert.equal(calls.length, 1, "no Fixer run after the cap");
  assert.deepEqual(night.jobs(), [
    { issue: "AZ-1", state: "PARKED", park: "fixer_budget_cap", attempts: 1 },
    { issue: "AZ-2", state: "PLANNED", park: null, attempts: 0 },
  ]);
  const statuses = night.withStore((store) => store.jobs.all().flatMap(({ key }) => store.attempts.ofJob(key).map(({ status }) => status)));
  assert.deepEqual(statuses, ["stopped"]);
  const [reached] = night.events("limit.reached");
  assert.equal(reached?.data?.["held_by"], "Tirion's budget cap");
  assert.match(reportOf(night), /Limits used up: Fixer runs at \d\d:\d\d EAT \(Tirion's budget cap\)\./);
});

test("a lost connection is tried once more when nothing was changed", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const calls = endBuilderWith(night, [75]);
  await night.run();
  assert.equal(calls.length, 2);
  assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [["MERGED", 1]]);
});

test("a lost connection after a change is a used attempt", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const calls = endBuilderWith(night, [75], true);
  await night.run();
  assert.equal(new Set(calls).size, 2);
  assert.deepEqual(night.jobs().map(({ state, attempts }) => [state, attempts]), [["MERGED", 2]]);
});

test("a review that changes files parks the job", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { reviewer } = night.adapters;
  night.adapters = {
    ...night.adapters,
    reviewer: {
      ...reviewer,
      review: async (context) => {
        appendFileSync(join(context.worktree, "library/module_1.py"), "x = 1\n");
        return { outcome: "approved", reasons: [] };
      },
    },
  };
  await night.run();
  assert.equal(night.jobs()[0]?.park, "review_changed_files");
});

test("a newer database is refused before anything is written", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await night.run();
  const lines = night.events().length;
  night.withStore((store) => store.db.prepare("UPDATE meta SET value = '99'").run());
  assert.equal(await night.run(), "preflight_failed");
  assert.equal(night.events().length, lines);
});

test("a broken log chain stops the crew as fatal and leaves an incident", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await night.run();
  const { time } = night.events()[0] ?? { time: "" };
  const file = join(night.folders.runs, time.slice(0, 10), `${time.slice(11, 13)}.jsonl`);
  writeFileSync(file, readFileSync(file, "utf8").replace('"new run"', '"old run"'));
  const before = readFileSync(file, "utf8");
  assert.equal(await night.run(), "fatal");
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a dry run stops at the first push as operator_stop, and nothing reaches the fork, also after a restart", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  for (const start of [1, 2]) {
    assert.equal(await night.run({ dryRun: true }), "operator_stop");
    assert.equal(night.events("dry_run.stopped").length, start);
    assert.equal(night.events("dry_run.stopped").at(-1)?.result, "dry run: stopped before the push");
    assert.equal(night.events("crew.stop").at(-1)?.data?.["note"], "dry run: stopped before the push");
    assert.deepEqual(night.world.state.branches, {}, "no branch was pushed");
    assert.equal(night.events("intent.written").length, 0, "no push was even intended");
    assert.equal(night.jobs()[0]?.state, "ANALYSING", "the push changes no state");
    const next = night.withStore((store) => store.jobs.all().map(({ key }) => store.checkpoints.latest(key)?.nextStep));
    assert.deepEqual(next, ["push"], "a restart begins at the push");
  }
});

test("the Vortex state is recorded and never blocks", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  night.adapters = { ...night.adapters, vortexReady: async () => false };
  assert.equal(await night.run(), "window_closed");
  assert.equal(night.events("preflight.vortex")[0]?.result, "not ready");
});

test("the worktrees of finished jobs are removed", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  await night.run();
  night.withStore((store) => {
    for (const job of store.jobs.all()) {
      for (const { worktree } of store.attempts.ofJob(job.key)) assert.equal(existsSync(worktree), false);
    }
  });
});
