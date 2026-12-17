import type { Clock } from "../../src/util/clock.js";

export class ManualClock implements Clock {
  private elapsed = 0;

  constructor(private readonly start = Date.parse("2026-12-17T00:12:00.000Z")) {}

  advance(ms: number): void {
    this.elapsed += ms;
  }

  now(): Date {
    return new Date(this.start + this.elapsed);
  }

  monoMs(): number {
    return this.elapsed;
  }

  async sleep(ms: number): Promise<void> {
    this.advance(ms);
  }
}
