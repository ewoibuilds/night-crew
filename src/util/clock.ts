import { setTimeout as delay } from "node:timers/promises";

export interface Clock {
  now(): Date;
  /** Milliseconds on a clock that never jumps. Use it for every duration. */
  monoMs(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => new Date(),
  monoMs: () => Number(process.hrtime.bigint() / 1_000_000n),
  sleep: async (ms, signal) => {
    await delay(ms, undefined, signal === undefined ? {} : { signal });
  },
};
