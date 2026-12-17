export type Mask = (text: string) => string;

export const MASKED = "[masked]";

const SHORTEST_SECRET = 8;

const SECRET_SHAPES: readonly RegExp[] = [
  /\bgh[opsur]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_\w{20,}/g,
  /\bsq[apu]_[a-f0-9]{20,}/gi,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /https:\/\/hooks\.slack\.com\/[^\s"'<>]+/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^-]*(?:-----END [A-Z ]*PRIVATE KEY-----)?/g,
];

const BEARER = /\b(bearer|basic)\s+[A-Za-z0-9+/=._~-]{8,}/gi;
/** The name parts are bounded, so that a long run of letters cannot make the search slow. */
const ASSIGNMENT = /\b([\w-]{0,40}(?:password|passwd|secret|token|api[_-]?key)[\w-]{0,40})(\s{0,4}[=:]\s{0,4})["']?[^\s"',;]{6,}["']?/gi;

/** Hides the given secret values, and anything that has the shape of a secret. */
export function createMask(secrets: Iterable<string | undefined> = []): Mask {
  const values = [...new Set(secrets)]
    .filter((value): value is string => value !== undefined && value.length >= SHORTEST_SECRET)
    .sort((a, b) => b.length - a.length);
  return (text) => {
    let masked = text;
    for (const value of values) masked = masked.replaceAll(value, MASKED);
    for (const shape of SECRET_SHAPES) masked = masked.replace(shape, MASKED);
    return masked.replace(BEARER, `$1 ${MASKED}`).replace(ASSIGNMENT, `$1$2${MASKED}`);
  };
}

export function maskValues<T>(value: T, mask: Mask): T {
  if (typeof value === "string") return mask(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => maskValues(item, mask)) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskValues(item as unknown, mask)])) as T;
}
