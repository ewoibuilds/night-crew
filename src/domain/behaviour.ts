const WORDS: Readonly<Record<string, string>> = { held: "held", broken: "broken", not_covered: "not covered", not_run: "not run" };

/** A behaviour verdict in words. A verdict that is missing or unknown is "not run", never "held". */
export const behaviourWords = (verdict: string | null | undefined): string => WORDS[verdict ?? ""] ?? "not run";

/** The most test ids a broken verdict names. */
export const MAX_NAMED_TESTS = 5;

export const MAX_TEST_ID_CHARS = 160;

/** The characters a named test id keeps. */
const TEST_ID_CHAR = /[A-Za-z0-9._:/[\]-]/u;

/** A test id as the crew shows it: other characters dropped, cut to 160 characters. Empty when nothing is left. */
export const safeTestId = (id: string): string =>
  [...id]
    .filter((char) => TEST_ID_CHAR.test(char))
    .join("")
    .slice(0, MAX_TEST_ID_CHARS);

/** At most 5 test ids, each filtered and cut, without empty or repeated ones. */
export const namedTests = (ids: readonly string[]): string[] =>
  [...new Set(ids.map(safeTestId).filter((id) => id !== ""))].slice(0, MAX_NAMED_TESTS);

/** The fixed start of a broken attempt's recorded reason; the named test ids follow it. */
export const BROKEN_REASON = "the candidate behaves differently";

const NOW_FAIL = "; base tests that now fail: ";

/** The reason a broken attempt records: the fixed words, then the named test ids. */
export const brokenReason = (ids: readonly string[]): string => {
  const named = namedTests(ids);
  return named.length === 0 ? BROKEN_REASON : `${BROKEN_REASON}${NOW_FAIL}${named.join(", ")}`;
};

/** The test ids in a broken attempt's reason, or undefined when the reason is not one `brokenReason` writes. */
export function testsOfBrokenReason(reason: string): string[] | undefined {
  if (reason === BROKEN_REASON) return [];
  if (!reason.startsWith(`${BROKEN_REASON}${NOW_FAIL}`)) return undefined;
  const ids = reason.slice(BROKEN_REASON.length + NOW_FAIL.length).split(", ");
  const fits = ids.length <= MAX_NAMED_TESTS && ids.every((id) => id !== "" && safeTestId(id) === id);
  return fits ? ids : undefined;
}
