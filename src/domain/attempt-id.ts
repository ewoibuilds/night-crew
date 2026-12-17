import { randomBytes } from "node:crypto";

export const ATTEMPT_ID_VARIABLE = "NIGHTCREW_ATTEMPT_ID";

const ATTEMPT_ID_PATTERN = /^nca-[0-9a-f]{40}$/;
const WORD_CHARACTER = /[0-9A-Za-z]/;

export function createAttemptId(): string {
  return `nca-${randomBytes(20).toString("hex")}`;
}

export function assertAttemptId(value: string): void {
  if (!ATTEMPT_ID_PATTERN.test(value)) throw new Error("Malformed attempt id.");
}

/** True when `value` occurs in `text` and is not part of a longer word on either side. */
export function containsWholeValue(text: string, value: string): boolean {
  if (value === "") return false;
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
    const before = text.charAt(at - 1);
    const after = text.charAt(at + value.length);
    if (!WORD_CHARACTER.test(before) && !WORD_CHARACTER.test(after)) return true;
  }
  return false;
}
