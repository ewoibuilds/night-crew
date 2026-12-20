import assert from "node:assert/strict";
import type { CrewOptions } from "../../src/crew.js";
import type { CrewHooks } from "../../src/omega/services.js";
import type { TestNight } from "./night.js";

const crashAt = (point: string): CrewHooks => ({
  reached: async (reached) => {
    if (reached === point) throw new Error(`the test stops the crew at ${point}`);
  },
});

/** Ends the crew at a point with an error it cannot explain, inside this process. The plug tests use real kills. */
export async function crash(night: TestNight, point: string, options: Partial<CrewOptions> = {}): Promise<void> {
  assert.equal(await night.run({ ...options, hooks: crashAt(point) }), "fatal");
}

/**
 * Leaves the state as a process killed without a clean stop leaves it (SIGKILL, power loss): the last start has no stop
 * recorded and its night stays open, so the next start continues it. A `fatal` stop finishes the night (`endsNight`), so
 * a test of what a kill keeps across the restart runs this after `crash`.
 */
export function asIfKilled(night: TestNight): void {
  night.withStore((store) => {
    const [last] = store.runs.recent(1);
    assert.ok(last, "a start to turn into a kill");
    store.db.prepare("UPDATE starts SET ended_at = NULL, stop_reason = NULL WHERE start_id = ?").run(last.id);
    store.db.prepare("UPDATE runs SET finished_at = NULL WHERE run_id = ?").run(last.runId);
  });
}

export function candidateOf(night: TestNight): string {
  const sha = night.withStore((store) => store.jobs.all()[0]?.candidateSha);
  assert.ok(sha);
  return sha;
}

export function assertParked(night: TestNight, park: string, critical: boolean): void {
  const [job] = night.jobs();
  assert.deepEqual([job?.state, job?.park], ["PARKED", park]);
  const line = night.events("job.state").findLast(({ data }) => data?.["state"] === "PARKED");
  assert.equal(line?.critical === true, critical, "reported as critical");
}
