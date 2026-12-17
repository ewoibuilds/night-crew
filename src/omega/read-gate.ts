import { isFlag, isText, orMissing } from "../adapters/ask.js";
import { judgeGate, type GateReading, type GateVerdict } from "../domain/gate.js";
import { askAdapter, type CrewServices } from "./services.js";

function isGateReading(value: GateReading): boolean {
  const { sha, status, complete, problems } = (value ?? {}) as Partial<GateReading>;
  return isText(sha) && isText(status) && isFlag(complete) && Array.isArray(problems);
}

export function readGate(services: CrewServices, sha: string): Promise<GateReading | undefined> {
  return askAdapter(services, {
    what: "the quality gate",
    call: () => services.adapters.gate.read(sha),
    accept: orMissing(isGateReading),
    park: "gate_unavailable",
  });
}

export interface GateAnswer {
  readonly verdict: GateVerdict;
  readonly reading: GateReading | undefined;
}

/** Waits for a complete analysis of exactly this commit, up to the time limit. */
export async function waitForGate(services: CrewServices, sha: string): Promise<GateAnswer> {
  const { adapters, limits, stop } = services;
  const startedAt = adapters.clock.monoMs();
  for (;;) {
    const reading = await readGate(services, sha);
    const verdict = judgeGate(reading, sha);
    if (verdict !== "unavailable" || adapters.clock.monoMs() - startedAt >= limits.gateTimeoutMs) return { verdict, reading };
    await adapters.clock.sleep(limits.gatePollMs, stop.cancel);
  }
}
