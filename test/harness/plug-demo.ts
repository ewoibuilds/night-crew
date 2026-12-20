import { randomInt } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localTime } from "../../src/report/local-time.js";
import type { Cleanup } from "../support/child.js";
import * as check from "./assertions.js";
import { KILL_POINTS, killPoint, type PlugSignal } from "./kill-points.js";
import { plugNight, pullPlugAt, runToTheEnd } from "./pull-the-plug.js";

const say = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

// QUARANTINED needs two crashes first, so a single random kill never lands there.
const RANDOM_POINTS = KILL_POINTS.filter(({ name }) => name !== "state:QUARANTINED");

const [, , wanted, hangUp] = process.argv;
const point = wanted === undefined ? RANDOM_POINTS[randomInt(RANDOM_POINTS.length)] : killPoint(wanted);
if (point === undefined) throw new Error("There are no kill points.");
const signal: PlugSignal = hangUp === "SIGHUP" ? "SIGHUP" : "SIGKILL";

const cleanups: (() => unknown)[] = [];
const t: Cleanup = {
  after: (work) => {
    if (work !== undefined) cleanups.push(work as () => unknown);
  },
};
const night = plugNight(mkdtempSync(join(tmpdir(), "night-crew-plug-")));
try {
  say(`Starting the crew with fake services in ${night.root}`);
  await pullPlugAt(t, night, point, signal);
  say(`Pulled the plug with ${signal} at ${point.name}`);
  say("Starting the crew again");
  await runToTheEnd(t, night);

  const resumed = night.events("crew.resumed").at(-1);
  const { stopped_at: stoppedAt, step, number, of } = resumed?.data ?? {};
  say(`Stopped at ${localTime(String(stoppedAt))}, picked up at ${localTime(String(resumed?.time))} from step ${number} of ${of} (${step})`);
  for (const job of night.jobs()) {
    const why = job.park === null ? "" : ` (${job.park})`;
    say(`  ${job.issue}: ${job.state}${why}, ${job.attempts} attempt(s)`);
  }
  check.assertOneOfEverything(night);
  check.assertNothingRepeated(night);
  check.assertLogIsWhole(night);
  check.assertOneNight(night);
  say("Checked: no step ran twice, one push, one pull request and at most one merge per job, the log chain is whole, and the night went on with its own window.");
  say(`The log and the Morning Report are in ${night.folders.runs}`);
} finally {
  for (const cleanup of cleanups) cleanup();
}
