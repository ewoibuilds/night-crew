const WORDS: Readonly<Record<string, string>> = { held: "held", broken: "broken", not_covered: "not covered", not_run: "not run" };

/** A behaviour verdict in words. A verdict that is missing or unknown is "not run", never "held". */
export const behaviourWords = (verdict: string | null | undefined): string => WORDS[verdict ?? ""] ?? "not run";
