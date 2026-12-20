import { plain, type ValueText } from "../report/plain.js";
import type { Mask } from "../runlog/mask.js";
import { testsOfBrokenReason } from "./behaviour.js";
import { shortShaOf } from "./links.js";

const NAME = /^[A-Za-z0-9._-]{1,40}$/u;

/**
 * The check an attempt failed, in the crew's words, from the reason the crew recorded for it. Undefined when the reason
 * names no check, such as a Fixer run that ended without a fix. No text from SonarQube or a test is ever used.
 */
export function failedCheckOf(detail: string, mask: Mask, v: ValueText = plain): string | undefined {
  if (detail.startsWith("the gate is ") || detail.startsWith("the fix leaves a new SonarQube issue in ")) return "the SonarQube gate";
  if (testsOfBrokenReason(detail) !== undefined) return "the behaviour check";
  if (detail === "the guards refused the diff") return "the guards";
  if (detail.startsWith("the Reviewer refused the candidate") || detail.startsWith("the stored verdict refused the candidate")) return "the review";
  const check = /^the (\S+) check failed$/u.exec(detail)?.[1];
  if (check === undefined) return undefined;
  return NAME.test(check) && mask(check) === check ? `the ${v(check)} check` : "a check";
}

/** An attempt before the one that passed, as the crew recorded it. */
export interface RedAttempt {
  readonly number: number;
  readonly status: string;
  readonly detail: string;
  /** The candidate commit of that attempt, when the crew recorded it. */
  readonly sha?: string;
}

/**
 * One line for a pull request whose earlier attempt failed a check and a later one passed, such as "Attempt 1 (commit
 * abc1234) failed the SonarQube gate; attempt 2 fixed it." Undefined when the earlier attempt failed no check.
 */
export function redThenGreenLine(earlier: RedAttempt, fixedBy: number, mask: Mask, v: ValueText = plain): string | undefined {
  if (earlier.status !== "failed" || !Number.isInteger(earlier.number) || earlier.number < 1 || fixedBy <= earlier.number) return undefined;
  const check = failedCheckOf(earlier.detail, mask, v);
  if (check === undefined) return undefined;
  const short = shortShaOf(earlier.sha);
  return `Attempt ${earlier.number} (${short === undefined ? "commit not recorded" : `commit ${short}`}) failed ${check}; attempt ${fixedBy} fixed it.`;
}
