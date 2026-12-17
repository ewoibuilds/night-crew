export interface GateReading {
  readonly sha: string;
  readonly status: string;
  /** False while SonarQube is still working on this analysis. */
  readonly complete: boolean;
  readonly problems: readonly string[];
}

export type GateVerdict = "ok" | "not_ok" | "unavailable";

/** A missing or partial analysis, or one of another commit, is no answer. Only exactly `OK` is a pass. */
export function judgeGate(reading: GateReading | undefined, sha: string): GateVerdict {
  if (reading === undefined || reading.sha !== sha || reading.complete !== true) return "unavailable";
  return reading.status === "OK" ? "ok" : "not_ok";
}
