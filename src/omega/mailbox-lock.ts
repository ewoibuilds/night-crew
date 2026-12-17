import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

/** Omega frees a lock whose pid was reused after 30 seconds, but gives up waiting for it after 15. */
export const MAILBOX_LOCK_PATIENCE_MS = 45_000;

const RETRY_PAUSE_MS = 250;

function isLockTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Timed out acquiring");
}

export async function withMailboxLockRetry<T>(
  operation: () => Promise<T>,
  onRetry: (waitedMs: number) => void = () => undefined,
  patienceMs = MAILBOX_LOCK_PATIENCE_MS,
): Promise<T> {
  const startedAt = performance.now();
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      const waitedMs = Math.round(performance.now() - startedAt);
      if (!isLockTimeout(error) || waitedMs >= patienceMs) throw error;
      onRetry(waitedMs);
      await delay(RETRY_PAUSE_MS);
    }
  }
}
