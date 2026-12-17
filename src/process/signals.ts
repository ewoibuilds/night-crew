export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export type StopSignal = (typeof STOP_SIGNALS)[number];

const ignore = (): void => undefined;

/** Returns a function that removes the handlers again. */
export function handleSignals(onSignal: (signal: StopSignal) => void): () => void {
  const handler = (signal: NodeJS.Signals): void => onSignal(signal as StopSignal);
  for (const signal of STOP_SIGNALS) process.on(signal, handler);
  // After SIGHUP the terminal is gone, and a failed write to it must not end the clean stop.
  const streams = [process.stdout, process.stderr];
  for (const stream of streams) stream.on("error", ignore);
  return () => {
    for (const signal of STOP_SIGNALS) process.off(signal, handler);
    for (const stream of streams) stream.off("error", ignore);
  };
}
