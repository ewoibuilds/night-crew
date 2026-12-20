import type { Mask } from "../runlog/mask.js";
import { reasonWords, type CardFacts } from "./decision-card.js";
import { checkRunUrl, commitUrl, isAllowedLink, shortShaOf, sonarPullRequestUrl, type LinkSettings } from "./links.js";
import { redThenGreenLine } from "./red-attempt.js";

/**
 * The Supervisor's handoff comments on a pull request: who decided what, in the crew's own words. Each comment carries a
 * hidden marker, so the crew posts it only when the pull request has no comment with that marker yet.
 */
export type HandoffKind = "review" | "gate";

/** The most of the Reviewer's reasons a comment shows. The rest are counted. */
export const MAX_SHOWN_REASONS = 5;
/** The longest reason, in characters, a comment shows. */
export const MAX_REASON_CHARS = 160;

const ATTEMPT_ID = /^nca-[0-9a-f]{40}$/u;
const FULL_SHA = /^[0-9a-f]{40}$/u;
/** Letters, digits, spaces and . , : ; ' ( ) - / _ only. */
const REASON_CHARACTERS = /^[\p{L}\p{N} .,:;'()/_-]+$/u;
const LINK_WORDS = /http|www/iu;

/**
 * The hidden marker of one comment: the attempt and the kind, and for a gate comment the commit it was read on, since a
 * branch updated with main is read again on its new head. Undefined when a value does not fit its pattern.
 */
export function handoffMarker(attemptId: string, kind: HandoffKind, sha?: string): string | undefined {
  if (!ATTEMPT_ID.test(attemptId)) return undefined;
  if (kind === "review") return `<!-- nightcrew:handoff attempt=${attemptId} kind=review -->`;
  return sha !== undefined && FULL_SHA.test(sha) ? `<!-- nightcrew:handoff attempt=${attemptId} kind=gate sha=${sha} -->` : undefined;
}

/**
 * A reason from the model is shown only when the mask leaves it as it is, it has at most `MAX_REASON_CHARS` characters,
 * it uses only the allowed characters, and it names no link. The text it returns has `_` escaped for Markdown.
 */
export function shownReason(reason: string, mask: Mask): string | undefined {
  const text = reason.trim();
  if (text === "" || mask(reason) !== reason || [...text].length > MAX_REASON_CHARS) return undefined;
  if (!REASON_CHARACTERS.test(text) || LINK_WORDS.test(text)) return undefined;
  return text.replaceAll("_", "\\_");
}

/** The Reviewer's words that pass the filter, at most `MAX_SHOWN_REASONS`, and how many are kept back. */
export function reviewerWords(reasons: readonly string[], mask: Mask): { readonly shown: readonly string[]; readonly kept: number } {
  const given = reasons.filter((reason) => reason.trim() !== "");
  const passing = given.map((reason) => shownReason(reason, mask)).filter((text) => text !== undefined);
  const shown = passing.slice(0, MAX_SHOWN_REASONS);
  return { shown, kept: given.length - shown.length };
}

function wordsLine(who: string, reasons: readonly string[], mask: Mask): string | undefined {
  const { shown, kept } = reviewerWords(reasons, mask);
  if (shown.length === 0 && kept === 0) return undefined;
  const quoted = shown.length === 0 ? "" : ` ${shown.map((text) => `"${text}"`).join("; ")}.`;
  const rest = kept === 0 ? "" : ` ${kept} ${kept === 1 ? "reason" : "reasons"} kept in the run log.`;
  return `- The Reviewer's words${who}:${quoted}${rest}`;
}

/** A time from the crew's clock as `YYYY-MM-DD HH:MM UTC`, or undefined when it is not one. */
export function utcMinute(iso: string | undefined): string | undefined {
  if (iso === undefined || Number.isNaN(Date.parse(iso))) return undefined;
  const text = new Date(iso).toISOString();
  return `${text.slice(0, 10)} ${text.slice(11, 16)} UTC`;
}

const linked = (label: string, url: string | undefined, settings: LinkSettings): string =>
  url !== undefined && isAllowedLink(url, settings) ? `[${label}](${url})` : label;

export interface Candidate {
  readonly number: number;
  readonly of: number;
}

const candidateText = ({ number, of }: Candidate): string => `candidate ${number} of ${of}`;

/** The candidate before this one that failed, as the decision card records it, and its commit when the crew knows it. */
export interface EarlierCandidate extends NonNullable<CardFacts["earlier"]> {
  readonly sha?: string;
  /** True when the earlier commit was pushed to its branch on the fork, so its link opens. */
  readonly pushed: boolean;
  /** The Reviewer's reasons when the Reviewer refused it. */
  readonly reviewerReasons: readonly string[];
}

export interface ReviewHandoff {
  readonly attemptId: string;
  readonly candidate: Candidate;
  readonly approved: boolean;
  /** When the verdict was recorded for this candidate, by the crew's clock. */
  readonly at?: string;
  readonly reasons: readonly string[];
  readonly earlier?: EarlierCandidate;
}

export interface GateHandoff {
  readonly attemptId: string;
  readonly candidate: Candidate;
  /** The commit the gate was read on. */
  readonly sha: string;
  readonly passed: boolean;
  readonly prNumber: number;
  readonly sonarProject?: string;
  /** The GitHub check run of the analysis, when the crew recorded its id. */
  readonly checkRunId?: number;
}

function earlierLines(earlier: EarlierCandidate, candidate: Candidate, settings: LinkSettings, mask: Mask, approved: boolean): string[] {
  const short = shortShaOf(earlier.sha);
  const commit =
    short === undefined ? "" : earlier.pushed ? ` (${linked(short, commitUrl(settings, earlier.sha), settings)})` : ` (${short}, never pushed)`;
  const words = reasonWords(earlier, mask);
  const failed = words === undefined ? "failed for a reason kept in the run log" : `failed because ${words}`;
  const line = `- Candidate ${earlier.number}${commit} ${failed}; its findings went to Tirion for candidate ${candidate.number}.`;
  const said = wordsLine(` on candidate ${earlier.number}`, earlier.reviewerReasons, mask);
  const red = approved ? redThenGreenLine(earlier, candidate.number, mask) : undefined;
  return [line, ...(said === undefined ? [] : [said]), ...(red === undefined ? [] : [`- ${red}`])];
}

/** The review comment: the verdict line, the Reviewer's words that pass the filter, and the failed candidate before. */
export function reviewComment(facts: ReviewHandoff, settings: LinkSettings, mask: Mask): string | undefined {
  const marker = handoffMarker(facts.attemptId, "review");
  if (marker === undefined) return undefined;
  const at = utcMinute(facts.at);
  const verdict = `${facts.approved ? "approved" : "refused"} ${candidateText(facts.candidate)}`;
  const lines = [`- Reviewer (Tirion, read-only) ${verdict}${at === undefined ? ", at a time not recorded" : ` at ${at}`}.`];
  const said = wordsLine("", facts.reasons, mask);
  if (said !== undefined) lines.push(said);
  if (facts.earlier !== undefined && facts.candidate.number > 1) lines.push(...earlierLines(facts.earlier, facts.candidate, settings, mask, facts.approved));
  return [...lines, "", marker].join("\n");
}

/** The gate comment: the result on the commit, with links to SonarQube Cloud and, when recorded, the check run. */
export function gateComment(facts: GateHandoff, settings: LinkSettings): string | undefined {
  const marker = handoffMarker(facts.attemptId, "gate", facts.sha);
  const short = shortShaOf(facts.sha);
  if (marker === undefined || short === undefined) return undefined;
  const links = [
    linked("SonarQube Cloud", sonarPullRequestUrl(facts.sonarProject, facts.prNumber), settings),
    linked("GitHub check run", checkRunUrl(settings, facts.checkRunId), settings),
  ].filter((text) => text.startsWith("["));
  const shown = links.length === 0 ? "" : ` (${links.join(", ")})`;
  const line = `- SonarQube quality gate on ${short}: ${facts.passed ? "passed" : "failed"}${shown}, for ${candidateText(facts.candidate)}.`;
  return [line, "", marker].join("\n");
}
