/** Text in the log can come from outside, so it must not be able to shape the report. */
export const plain = (value: unknown): string =>
  String(value ?? "unknown")
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|#]/g, String.raw`\$&`);

/** A value for Slack: one line and no Markdown escapes. Slack's own escaping comes later, in `safeSlackText`. */
export const oneLine = (value: unknown): string => String(value ?? "unknown").replace(/\s+/g, " ").trim();

/** Formats one value from the log for the text it goes into. */
export type ValueText = (value: unknown) => string;

export const list = (lines: readonly string[], none: string): string[] =>
  lines.length > 0 ? lines.map((line) => `- ${line}`) : [none];

/** A count from the log, or 0 when the line has none. */
export const countOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export const percent = (share: number): string => `${Math.round(share * 100)}%`;

export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
