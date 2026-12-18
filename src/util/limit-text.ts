export const MAX_FINDING_BYTES = 4 * 1024;

/** The most bytes of an attempt's diff kept as evidence. */
export const MAX_EVIDENCE_BYTES = 64 * 1024;

/** Cuts text to a number of UTF-8 bytes, never inside a character, and says how much was cut. */
export function limitText(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const ending = ` [cut, ${bytes.length} bytes in all]`;
  let end = maxBytes - Buffer.byteLength(ending);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString("utf8")}${ending}`;
}
