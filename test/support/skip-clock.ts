import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { systemClock, type Clock } from "../../src/util/clock.js";
import { writeFileAtomic } from "../../src/util/atomic-file.js";

/** The longest a skipped sleep really waits, so that other timers and a stop still get their turn. */
const REAL_WAIT_MS = 5;

/**
 * A clock whose sleeps skip ahead. The wall clock is real time plus the time skipped so far, kept in a file so that it
 * survives a killed crew. The monotonic clock stays real, so heartbeat ages and timeouts keep their meaning.
 */
export class SkipClock implements Clock {
  constructor(private readonly file: string) {}

  skipped(): number {
    return existsSync(this.file) ? Number(readFileSync(this.file, "utf8")) : 0;
  }

  skip(ms: number): void {
    writeFileAtomic(this.file, String(this.skipped() + Math.max(0, ms)));
  }

  now(): Date {
    return new Date(Date.now() + this.skipped());
  }

  monoMs(): number {
    return systemClock.monoMs();
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const real = Math.min(Math.max(0, ms), REAL_WAIT_MS);
    await delay(real, undefined, signal === undefined ? {} : { signal });
    this.skip(ms - real);
  }
}
