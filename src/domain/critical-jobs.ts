import { isCriticalPark, PARK_REASONS, type ParkReason } from "./states.js";

/** The SonarQube severities whose issue is critical when the night leaves it unfixed. */
export const CRITICAL_SEVERITIES: ReadonlySet<string> = new Set(["BLOCKER", "CRITICAL"]);

/** A severity as SonarQube names it; anything else counts as no severity. */
const SEVERITY = /^[A-Z]{1,20}$/u;

const isParkReason = (value: unknown): value is ParkReason => (PARK_REASONS as readonly unknown[]).includes(value);

/** Why a job is a critical item: its issue is BLOCKER or CRITICAL and not fixed, or its park reason is a critical one. */
export type CriticalJobKind = "stopped" | "over_limits" | "not_fixed";

export interface CriticalJob {
  readonly kind: CriticalJobKind;
  /** The severity as read, or "" when it was not recorded or does not fit. */
  readonly severity: string;
  /** For `stopped`: `quarantined` or the park reason, one of the crew's own words. */
  readonly why?: string;
  /** The crew's lead sentence, without a full stop: the notifier's critical message and the report say the same. */
  readonly lead: string;
}

/**
 * The one rule for a critical job, shared by the notifier (which sends the critical message) and the reports (which
 * lead with it): a quarantined job or a park for a critical reason, whatever the severity; or a BLOCKER or CRITICAL issue
 * that was parked, quarantined or skipped as over the limits.
 */
export function criticalJob(state: unknown, park: unknown, severity: unknown): CriticalJob | undefined {
  const level = typeof severity === "string" && SEVERITY.test(severity) ? severity : "";
  const criticalPark = (state === "PARKED" && isParkReason(park) && isCriticalPark(park)) || state === "QUARANTINED";
  if (criticalPark && !CRITICAL_SEVERITIES.has(level)) {
    const why = state === "QUARANTINED" ? "quarantined" : String(park);
    return { kind: "stopped", severity: level, why, lead: `A job was stopped: ${why}` };
  }
  if (!CRITICAL_SEVERITIES.has(level)) return undefined;
  if (state === "SKIPPED") return { kind: "over_limits", severity: level, lead: `A ${level} issue is over the limits` };
  if (state === "PARKED" || state === "QUARANTINED") return { kind: "not_fixed", severity: level, lead: `A ${level} issue was not fixed` };
  return undefined;
}
