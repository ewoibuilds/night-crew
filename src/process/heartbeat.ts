import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../util/atomic-file.js";
import type { Clock } from "../util/clock.js";
import type { HostProcess } from "./identity.js";

export interface Beat extends HostProcess {
  readonly time: string;
  readonly monoMs: number;
}

export type HeartbeatHealth = "alive" | "stale" | "missing";

export class Heartbeat {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly file: string,
    private readonly self: HostProcess,
    private readonly clock: Pick<Clock, "now" | "monoMs">,
  ) {}

  start(intervalMs: number): void {
    this.beat();
    this.timer = setInterval(() => this.beat(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private beat(): void {
    const beat: Beat = { ...this.self, time: this.clock.now().toISOString(), monoMs: this.clock.monoMs() };
    writeFileAtomic(this.file, `${JSON.stringify(beat)}\n`);
  }
}

export function readBeat(file: string): Beat | undefined {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Beat) : undefined;
}

/** The monotonic clock counts from boot and is shared by all processes, so ages compare within one boot. */
export function checkHeartbeat(file: string, bootId: string, monoMs: number, maxAgeMs: number): HeartbeatHealth {
  const beat = readBeat(file);
  if (beat === undefined) return "missing";
  return beat.bootId === bootId && monoMs - beat.monoMs <= maxAgeMs ? "alive" : "stale";
}
