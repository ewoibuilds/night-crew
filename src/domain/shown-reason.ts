import type { Mask } from "../runlog/mask.js";

/** The longest reason, in characters, the crew shows. */
export const MAX_REASON_CHARS = 160;

/** Letters, digits, spaces and . , : ; ' ( ) - / _ only. */
const REASON_CHARACTERS = /^[\p{L}\p{N} .,:;'()/_-]+$/u;
const LINK_WORDS = /http|www/iu;

/**
 * Recorded words are shown only when the mask leaves them as they are, they have at most `MAX_REASON_CHARS` characters,
 * they use only the allowed characters, and they name no link. Returns them trimmed, as they are, or undefined.
 */
export function fittingReason(reason: string, mask: Mask): string | undefined {
  const text = reason.trim();
  if (text === "" || mask(reason) !== reason || [...text].length > MAX_REASON_CHARS) return undefined;
  if (!REASON_CHARACTERS.test(text) || LINK_WORDS.test(text)) return undefined;
  return text;
}

/** `fittingReason`, with `_` escaped for Markdown. */
export function shownReason(reason: string, mask: Mask): string | undefined {
  return fittingReason(reason, mask)?.replaceAll("_", "\\_");
}
