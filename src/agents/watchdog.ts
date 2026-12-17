import { checkHeartbeat, type HeartbeatHealth } from "../process/heartbeat.js";
import { runRole } from "../omega/runtime.js";
import { readBootId } from "../process/identity.js";
import type { Clock } from "../util/clock.js";

const MISSED_BEATS = 6;

/** Runs in a process of its own, so it still works when the crew does not. */
export function watchHeartbeat(file: string, heartbeatMs: number, clock: Pick<Clock, "monoMs">): Promise<HeartbeatHealth> {
  return runRole("watchdog", async () => checkHeartbeat(file, readBootId(), clock.monoMs(), heartbeatMs * MISSED_BEATS));
}
