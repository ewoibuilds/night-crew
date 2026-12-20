import { localTime } from "../report/local-time.js";

/** The facts of a start's night, as the `crew.start` line keeps them. All times are UTC. */
export interface NightWindow {
  readonly continued: boolean;
  /** When the night began, which is when its window began. */
  readonly startedAt: string;
  readonly windowEnd: string;
  /** When this start came up. */
  readonly now: string;
}

/** A time in UTC and, when it differs, in the report's time zone, such as "04:30 UTC (07:30 EAT)". */
function inBothZones(iso: string, timeZone?: string): string {
  const utc = localTime(iso, "UTC");
  const local = localTime(iso, timeZone);
  return local === utc ? utc : `${utc} (${local})`;
}

function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes % 60} min` : `${hours} h ${minutes % 60} min`;
}

/** Says plainly whether this start opened a new night or continued one, and when the night's window ends. */
export function nightWindowText({ continued, startedAt, windowEnd, now }: NightWindow, timeZone?: string): string {
  const ends = `its window ends at ${inBothZones(windowEnd, timeZone)}, in ${duration(Date.parse(windowEnd) - Date.parse(now))}`;
  if (!continued) return `This start opened a new night; ${ends}.`;
  return `This start continued the night that began at ${inBothZones(startedAt, timeZone)}; ${ends}.`;
}
