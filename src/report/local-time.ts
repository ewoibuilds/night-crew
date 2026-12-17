/** Only English as used in the region knows short names such as EAT. Elsewhere the label is an offset, such as GMT+3. */
const LOCALE = "en-KE";

/** For people only. Everything that is stored stays in UTC. */
export function localTime(utc: string, timeZone?: string): string {
  const format = new Intl.DateTimeFormat(LOCALE, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
    ...(timeZone === undefined ? {} : { timeZone }),
  });
  const parts = new Map(format.formatToParts(new Date(utc)).map(({ type, value }) => [type, value]));
  return `${parts.get("hour")}:${parts.get("minute")} ${parts.get("timeZoneName")}`;
}
