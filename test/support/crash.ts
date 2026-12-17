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
