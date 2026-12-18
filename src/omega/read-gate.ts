import { isFlag, isText, orMissing } from "../adapters/ask.js";
import type { GateTarget } from "../adapters/types.js";
import { judgeGate, type GateReading, type GateVerdict } from "../domain/gate.js";
import { askAdapter, type CrewServices } from "./services.js";

function isGateReading(value: GateReading): boolean {
  const { sha, status, complete, problems } = (value ?? {}) as Partial<GateReading>;
  return isText(sha) && isText(status) && isFlag(complete) && Array.isArray(problems);
}

export function readGate(services: CrewServices, target: GateTarget): Promise<GateReading | undefined> {
  return askAdapter(services, {
    what: "the quality gate",
    call: () => services.adapters.gate.read(target),
    accept: orMissing(isGateReading),
    park: "gate_unavailable",
  });
}

export interface GateAnswer {
  readonly verdict: GateVerdict;
  readonly reading: GateReading | undefined;
}

/** Waits for a complete analysis of exactly this commit on its branch, up to the time limit. */
export async function waitForGate(services: CrewServices, target: GateTarget): Promise<GateAnswer> {
  const { adapters, limits, stop } = services;
  const startedAt = adapters.clock.monoMs();
  for (;;) {
    const reading = await readGate(services, target);
    const verdict = judgeGate(reading, target.sha);
    if (verdict !== "unavailable" || adapters.clock.monoMs() - startedAt >= limits.gateTimeoutMs) return { verdict, reading };
    await adapters.clock.sleep(limits.gatePollMs, stop.cancel);
  }
}
