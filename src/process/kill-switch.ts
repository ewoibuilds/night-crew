import { existsSync } from "node:fs";

export const killSwitchIsOn = (file: string): boolean => existsSync(file);

/** Returns a function that ends the watch. */
export function watchKillSwitch(file: string, onFound: () => void, pollMs: number): () => void {
  const timer = setInterval(() => {
    if (!killSwitchIsOn(file)) return;
    clearInterval(timer);
    onFound();
  }, pollMs);
  timer.unref();
  return () => clearInterval(timer);
}
