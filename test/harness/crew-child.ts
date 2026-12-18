import { runCrew } from "../../src/crew.js";
import { STOP_EXIT_CODES } from "../../src/domain/stop-reasons.js";
import type { CrewHooks } from "../../src/omega/services.js";
import { StopControl } from "../../src/process/stop-control.js";
import { fakeAdapters, type FakeOptions } from "../fakes/adapters.js";
import { FakeWorld } from "../fakes/world.js";
import { FAST_LIMITS, foldersOf, worldFolder } from "../support/night.js";

export interface ChildOptions extends FakeOptions {
  /** The crew waits here, the first time it arrives, until it is killed or asked to stop. */
  readonly pauseAt?: string;
  /** Which arrival at `pauseAt` the crew waits at, counting from 1. The first when not given. */
  readonly pauseOn?: number;
  /** An error that nothing catches is thrown here, outside the crew's own calls. */
  readonly throwAt?: string;
  readonly signalGraceMs?: number;
}

function pausingHooks({ pauseAt, pauseOn = 1, throwAt }: ChildOptions, stop: StopControl): CrewHooks {
  let waiting = pauseAt !== undefined;
  let arrivals = 0;
  return {
    reached: async (point) => {
      if (point === throwAt) {
        setTimeout(() => {
          throw new Error("nothing catches this");
        }, 0);
        await new Promise(() => undefined);
      }
      if (!waiting || point !== pauseAt) return;
      arrivals += 1;
      if (arrivals < pauseOn) return;
      waiting = false;
      const keepAlive = setInterval(() => undefined, 1_000);
      await new Promise<void>((resolve) => {
        stop.drain.addEventListener("abort", () => resolve(), { once: true });
      });
      clearInterval(keepAlive);
    },
  };
}

const [, , root, json] = process.argv;
if (root === undefined) throw new Error("Usage: crew-child <folder> [options as JSON]");
const options = JSON.parse(json ?? "{}") as ChildOptions;
const stop = new StopControl();
const reason = await runCrew({
  folders: foldersOf(root),
  adapters: fakeAdapters(new FakeWorld(worldFolder(root)), options),
  secrets: [],
  limits: { ...FAST_LIMITS, signalGraceMs: options.signalGraceMs ?? FAST_LIMITS.signalGraceMs },
  hooks: pausingHooks(options, stop),
  stop,
  preflight: () => [],
});
process.exitCode = STOP_EXIT_CODES[reason];
