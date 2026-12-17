import { judgeGate, type GateReading } from "./gate.js";
import type { ParkReason } from "./states.js";

export interface MergeFacts {
  /** The commit that passed every check, and the commit of main it was built on. */
  readonly verifiedSha: string;
  readonly verifiedMainSha: string;
  readonly headSha: string;
  readonly mainSha: string;
  readonly gate: GateReading | undefined;
}

export interface MergeRefusal {
  readonly reason: ParkReason;
  readonly note: string;
}

export function refuseMerge(facts: MergeFacts): MergeRefusal | undefined {
  if (facts.headSha !== facts.verifiedSha) {
    return { reason: "head_changed", note: `the pull request head is ${facts.headSha}, not the verified ${facts.verifiedSha}` };
  }
  const verdict = judgeGate(facts.gate, facts.headSha);
  if (verdict === "unavailable") {
    return { reason: "gate_unavailable", note: "there is no complete gate reading for the pull request head" };
  }
  if (verdict === "not_ok") return { reason: "gate_not_ok", note: `the gate is ${facts.gate?.status ?? "unknown"}` };
  if (facts.mainSha !== facts.verifiedMainSha) {
    return { reason: "main_moved", note: `main moved from ${facts.verifiedMainSha} to ${facts.mainSha}` };
  }
  return undefined;
}
