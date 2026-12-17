import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

export async function waitUntil(what: string, condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting until ${what}.`);
    await delay(5);
  }
}
