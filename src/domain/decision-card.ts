import type { BehaviourVerdict } from "../adapters/types.js";
import type { AutonomyMode, ChangeKind } from "../config/autonomy.js";
import { hidePaths } from "../notify/blocks.js";
import { mergeSwitchWords } from "../process/hold-merges.js";
import { plain } from "../report/plain.js";
import type { Mask } from "../runlog/mask.js";
import { isPickReason, PICK_REASON_WORDS, type PickReason } from "../store/rankings.js";
import { limitText } from "../util/limit-text.js";
import { BROKEN_REASON, testsOfBrokenReason } from "./behaviour.js";
import { ISSUE, issueUrl, PROJECT, RULE, rulePageUrl, SHA } from "./links.js";
import { redThenGreenLine } from "./red-attempt.js";
import { shownReason } from "./shown-reason.js";

/** The decision card is the pull request body. GitHub shows it whole; it stays well under its limit. */
export const MAX_CARD_CHARS = 3_000;

const MAX_CELL_BYTES = 120;
const MAX_CHECK_ROWS = 12;

export const NOT_RECORDED = "not recorded";

const FILE = /^[A-Za-z0-9._/-]{1,200}$/;
const KEY = /^[A-Za-z0-9._-]{1,200}$/;
const NAME = /^[A-Za-z0-9._-]{1,40}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/** The facts the crew recorded for one attempt. A fact it could not find is undefined, and its row says so. */
export interface CardFacts {
  readonly issueKey: string;
  readonly rule: string;
  readonly file: string;
  /** The file the job was planned for. The card names a file only when it is this one. */
  readonly jobFile: string;
  /** The line of the issue, from the job's issue facts. A file-level issue has none. */
  readonly line?: number;
  /** The SonarQube project key from the crew's settings. */
  readonly sonarProject?: string;
  readonly jobKey: string;
  /** The commit the pull request is opened with. */
  readonly headSha: string;
  readonly attempt?: { readonly number: number; readonly of: number };
  /** Changed lines of the diff the guards passed, and its files, added lines and removed lines. */
  readonly guards?: {
    readonly diffLines: number | undefined;
    readonly files: number | undefined;
    readonly added: number | undefined;
    readonly removed: number | undefined;
  };
  /** The checks the Verifier ran, in order, with their time when it was recorded. */
  readonly checks?: readonly { readonly name: string; readonly ms: number | undefined }[];
  readonly behaviour: BehaviourVerdict | null;
  /** How long the Breaker's check took, when it was recorded. */
  readonly behaviourMs?: number;
  /** The Breaker's notes in the crew's words, when they were recorded. Shown only when they pass the reason filter. */
  readonly behaviourNotes?: string;
  /** The gate as read by the gate step, and the commit it was read on. */
  readonly gate?: { readonly status: string; readonly sha: string };
  readonly review?: { readonly approved: boolean; readonly model: string; readonly promptVersion: string; readonly reasons: number };
  /** The model the Fixer runs, from the crew's model settings. */
  readonly fixerModel?: string;
  /**
   * The candidate before this one, when it failed: its number, status and recorded reason, and the sources of its
   * findings. Only fixed words chosen from the reason reach the card, never the reason or a finding itself.
   */
  readonly earlier?: {
    readonly number: number;
    readonly status: string;
    readonly detail: string;
    readonly findingSources: readonly string[];
    /** Its candidate commit, from the crew's own step lines, when they hold it. */
    readonly sha?: string;
  };
  /**
   * How the Planner ordered the round that planned the job: by its model, with the reason code the job was picked for,
   * or by the rules alone. Left out for a job planned before rankings were kept.
   */
  readonly planner?: { readonly ranked: "model" | "rules"; readonly reason?: PickReason };
  readonly kind: ChangeKind;
  readonly mode: AutonomyMode;
  /** The merge switch as read when the card was built. */
  readonly holdMerges: boolean;
}

export const AUTOMERGE_CLOSING =
  "Merges only if every floor above passed, every expected check on this commit has completed after the pull request opened, and the branch is up to date with main (updated and retested when it was not).";

export const SWITCH_CLOSING = "Held for a person: merges are switched off for this night.";

export const policyClosing = (kind: ChangeKind): string => `Held for a person by policy: ${kind} changes are pr-only.`;

/** A value that does not match its pattern is replaced by the job id, never printed raw. */
const checked = (value: string, pattern: RegExp, jobId: string): string => (pattern.test(value) ? value : jobId);

const safeKey = (key: string): string => (KEY.test(key) ? key : "unknown");

/** The file when it is the job's and fits its pattern, else undefined. */
function fileOf({ file, jobFile }: CardFacts): string | undefined {
  const parts = file.split("/");
  const fits = file === jobFile && FILE.test(file) && !file.startsWith("/") && !parts.includes("..") && !parts.includes("");
  return fits ? file : undefined;
}

const safeFile = (facts: CardFacts, jobId: string): string => fileOf(facts) ?? jobId;

const shortSha = (sha: string): string => (SHA.test(sha) ? sha.slice(0, 7) : NOT_RECORDED);

const seconds = (ms: number | undefined): string =>
  ms === undefined || !Number.isFinite(ms) || ms < 0 ? `time ${NOT_RECORDED}` : `${(ms / 1000).toFixed(1)} s`;

const lineCount = (count: number | undefined): string =>
  count === undefined || !Number.isInteger(count) || count < 0 ? `line count ${NOT_RECORDED}` : `${count} ${count === 1 ? "line" : "lines"}`;

type Row = readonly [floor: string, result: string, detail: string];

/** The words merges follow for a verdict other than held or broken. */
export const ONLY_BROKEN_STOPS = "only broken stops a merge";

/** The Breaker's notes when they pass the reason filter, without a closing full stop; else undefined. */
function behaviourNote(notes: string | undefined, mask: Mask): string | undefined {
  if (notes === undefined || hidePaths(notes) !== notes) return undefined;
  return shownReason(notes, mask)?.replace(/\.$/u, "");
}

function behaviourRow({ behaviour: verdict, behaviourMs: ms, behaviourNotes }: CardFacts, mask: Mask): Row {
  const time = ms === undefined ? "" : `; ${seconds(ms)}`;
  const note = behaviourNote(behaviourNotes, mask);
  if (verdict === "held") return ["Behaviour proof", "held", `${note ?? "the base's tests pass against the change and ran the changed lines"}${time}`];
  if (verdict === "broken") return ["Behaviour proof", "failed", `broken: ${note ?? "a base test that passed on the base fails on the change"}${time}`];
  if (verdict === "not_covered") return ["Behaviour proof", "not covered", `${note ?? "no changed line was shown to run"}; ${ONLY_BROKEN_STOPS}${time}`];
  return ["Behaviour proof", "not run", `${note ?? "the behaviour check gave no verdict"}; ${ONLY_BROKEN_STOPS}${time}`];
}

/** Escapes a recorded value for the table. The crew's own words are not passed through it. */
type Value = (value: string) => string;

function checkRows(checks: CardFacts["checks"], v: Value): Row[] {
  if (checks === undefined || checks.length === 0) return [["Checks", NOT_RECORDED, "the verify facts of this attempt were not found"]];
  const shown = checks.slice(0, MAX_CHECK_ROWS);
  const rows: Row[] = shown.map(({ name, ms }, index) => [`Check ${NAME.test(name) ? v(name) : `${index + 1}`}`, "passed", seconds(ms)]);
  if (checks.length > shown.length) rows.push(["Checks", "passed", `${checks.length - shown.length} more checks passed`]);
  return rows;
}

function gateRow(gate: CardFacts["gate"], headSha: string, v: Value): Row {
  if (gate === undefined || gate.sha !== headSha) return ["SonarQube gate", NOT_RECORDED, "the gate reading of this commit was not found"];
  return ["SonarQube gate", gate.status === "OK" ? "passed" : "not passed", `${v(gate.status)}, read on ${shortSha(gate.sha)}`];
}

function reviewerRow(review: CardFacts["review"], v: Value): Row {
  if (review === undefined) return ["Reviewer", NOT_RECORDED, "the review of this commit was not found"];
  const who = `model ${v(review.model)}, prompt ${v(review.promptVersion)}`;
  if (review.approved) return ["Reviewer", "passed", `no objection; ${who}`];
  const reasons = `${review.reasons} ${review.reasons === 1 ? "reason" : "reasons"}`;
  return ["Reviewer", "refused", `refused (${reasons}, in the findings); ${who}`];
}

/** Only a code from the fixed list reaches the card, with its fixed words. */
function plannerRows(planner: CardFacts["planner"]): Row[] {
  if (planner === undefined) return [];
  if (planner.ranked === "rules") return [["Planner", "rules only", "the round was ranked by the rules alone"]];
  if (planner.reason === undefined || !isPickReason(planner.reason)) return [["Planner", "model-ranked", "after the model's picks, in rule order"]];
  return [["Planner", "model-ranked", `picked for ${planner.reason}: ${PICK_REASON_WORDS[planner.reason]}`]];
}

function rowsOf(facts: CardFacts, v: Value, mask: Mask): Row[] {
  const guards: Row =
    facts.guards === undefined
      ? ["Guards", NOT_RECORDED, "the verify facts of this attempt were not found"]
      : ["Guards", "passed", `one file changed, ${lineCount(facts.guards.diffLines)}, no suppression`];
  return [
    guards,
    ...checkRows(facts.checks, v),
    behaviourRow(facts, mask),
    gateRow(facts.gate, facts.headSha, v),
    reviewerRow(facts.review, v),
    ...plannerRows(facts.planner),
    ["Autonomy policy", facts.mode, `${facts.kind} changes`],
    ["Merge switch", mergeSwitchWords(facts.holdMerges), `state/HOLD_MERGES ${facts.holdMerges ? "present" : "absent"}`],
  ];
}

export function closingLine({ mode, kind, holdMerges }: Pick<CardFacts, "mode" | "kind" | "holdMerges">): string {
  if (mode !== "automerge") return policyClosing(kind);
  return holdMerges ? SWITCH_CLOSING : AUTOMERGE_CLOSING;
}

function firstLine(facts: CardFacts, mask: Mask): string {
  const jobId = safeKey(facts.jobKey);
  // A value that fails its pattern is shown as the job id, in code, as the crew made it.
  const shown = (value: string, pattern: RegExp): string =>
    checked(value, pattern, "") === "" ? `\`${jobId}\`` : plain(hidePaths(mask(value)));
  const issue = shown(facts.issueKey, ISSUE);
  const rule = shown(facts.rule, RULE);
  return `Fixes SonarQube issue ${issue} (${rule}) in \`${mask(safeFile(facts, jobId))}\`.`;
}

/** A whole count of zero or more, else undefined. */
const countOf = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;

const counted = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/**
 * What SonarQube found, in the crew's words: the rule, the file and the line, and links to the issue and to the rule's
 * page. A value is shown only when it fits its pattern and the mask leaves it as it is; else it is left out.
 */
function foundLines(facts: CardFacts, mask: Mask): string[] {
  const fits = (value: string | undefined, pattern: RegExp): string | undefined =>
    value !== undefined && pattern.test(value) && mask(value) === value ? value : undefined;
  const rule = fits(facts.rule, RULE);
  const issue = fits(facts.issueKey, ISSUE);
  const project = fits(facts.sonarProject, PROJECT);
  const file = fileOf(facts);
  const shownFile = file !== undefined && mask(file) === file ? file : undefined;
  const line = facts.line !== undefined && Number.isInteger(facts.line) && facts.line >= 1 ? facts.line : undefined;
  const where = [
    rule === undefined ? undefined : `rule \`${rule}\``,
    shownFile === undefined ? undefined : `file \`${shownFile}\``,
    line === undefined ? undefined : `line ${line}`,
  ].filter((part) => part !== undefined);
  const lines: string[] = [];
  if (where.length > 0) {
    const text = where.join(", ");
    lines.push(`- ${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
  }
  const url = issueUrl(project, issue);
  if (url !== undefined) lines.push(`- [Issue ${plain(issue)} on SonarQube Cloud](${url})`);
  const page = rulePageUrl(rule);
  if (page !== undefined) lines.push(`- [What the rule asks for](${page})`);
  return lines.length > 0 ? lines : ["- The issue's rule, file and line are left out: none of them fits its pattern."];
}

/** The size of the tested diff, from the crew's verify facts. */
function changedLine(guards: CardFacts["guards"]): string {
  const files = countOf(guards?.files);
  const added = countOf(guards?.added);
  const removed = countOf(guards?.removed);
  const parts = [
    files === undefined ? undefined : counted(files, "file", "files"),
    added === undefined ? undefined : `${counted(added, "line", "lines")} added`,
    removed === undefined ? undefined : `${counted(removed, "line", "lines")} removed`,
  ].filter((part) => part !== undefined);
  const size = parts.length === 0 ? `The size of the tested diff was ${NOT_RECORDED}.` : `The tested diff: ${parts.join(", ")}.`;
  return `${size} The full change is in the Files tab.`;
}

/** The model when it fits its pattern and the mask leaves it as it is, escaped; else undefined, and it is left out. */
const modelOf = (model: string | undefined, mask: Mask): string | undefined =>
  model !== undefined && MODEL.test(model) && mask(model) === model ? plain(model) : undefined;

const named = (who: string, model: string | undefined): string => (model === undefined ? who : `${who}, ${model}`);

/** Fixed reasons, as the crew records them, and the words the card uses for each. */
const FIXED_REASONS: ReadonlyMap<string, string> = new Map([
  ["the Fixer changed nothing", "the Fixer changed nothing"],
  ["the guards refused the diff", "the guards refused the diff"],
  ["the worktree changed after the candidate was committed", "the worktree changed after the candidate was committed"],
  ["the candidate changed while the crew was down", "the candidate changed while the crew was down"],
]);

/** Reasons that start with fixed words and go on with a recorded value, and the words the card uses for each. */
const REASON_PREFIXES: readonly (readonly [prefix: string, words: string])[] = [
  ["the Reviewer refused the candidate", "the Reviewer refused it"],
  ["the stored verdict refused the candidate", "the Reviewer refused it"],
  ["the gate is ", "the SonarQube quality gate did not pass"],
  ["the fix leaves a new SonarQube issue in ", "the fix left a new SonarQube issue in the file"],
  ["the Fixer ended with ", "the Fixer run ended without a fix"],
];

/** The card's own words for why the earlier candidate failed, or undefined when its reason is not one the crew writes. */
export function reasonWords({ status, detail }: NonNullable<CardFacts["earlier"]>, mask: Mask): string | undefined {
  if (status === "killed") return "it was interrupted before any check ran";
  const broken = testsOfBrokenReason(detail);
  if (broken !== undefined) {
    const shown = broken.filter((id) => mask(id) === id);
    if (shown.length === 0) return BROKEN_REASON;
    return `${BROKEN_REASON}: base ${shown.length === 1 ? "test" : "tests"} ${shown.map((id) => `\`${id}\``).join(", ")} passed on the base and failed on it`;
  }
  const fixed = FIXED_REASONS.get(detail);
  if (fixed !== undefined) return fixed;
  const check = /^the (\S+) check failed$/.exec(detail)?.[1];
  if (check !== undefined) return NAME.test(check) && mask(check) === check ? `the ${plain(check)} check failed` : "a check failed";
  return REASON_PREFIXES.find(([prefix]) => detail.startsWith(prefix))?.[1];
}

/** The line on the earlier candidate, for a candidate after the first. */
function earlierLine(earlier: CardFacts["earlier"], mask: Mask): string | undefined {
  if (earlier === undefined || !Number.isInteger(earlier.number) || earlier.number < 1) return undefined;
  const words = reasonWords(earlier, mask);
  const failed = words === undefined ? `Candidate ${earlier.number} failed` : `Candidate ${earlier.number} failed because ${words}`;
  const given = earlier.findingSources.includes("sonarqube")
    ? "its SonarQube findings were given to Tirion for this candidate"
    : earlier.findingSources.length > 0
      ? "its findings were given to Tirion for this candidate"
      : "its reason was given to Tirion for this candidate";
  return `${failed}; ${given}.`;
}

/** Which tool wrote, reviewed and checked the fix, from the crew's facts and fixed words only. */
function whoLines(facts: CardFacts, mask: Mask): string[] {
  const { attempt, review, gate } = facts;
  const candidate =
    attempt === undefined || !Number.isInteger(attempt.number) || !Number.isInteger(attempt.of)
      ? `candidate number ${NOT_RECORDED}`
      : `candidate ${attempt.number} of ${attempt.of}`;
  const fixer = `Fixer: ${named("Tirion, headless", modelOf(facts.fixerModel, mask))}, ${candidate}`;
  const reviewer =
    review === undefined
      ? "Reviewer: Tirion, read-only: the review of this commit was not found"
      : `Reviewer: ${named("Tirion, read-only", modelOf(review.model, mask))}: ${
          review.approved ? "approved" : `refused (${counted(review.reasons, "reason", "reasons")}, in the findings)`
        }`;
  const sonar =
    gate === undefined || gate.sha !== facts.headSha
      ? "SonarQube: the gate reading of this commit was not found"
      : `SonarQube: quality gate ${gate.status === "OK" ? "passed" : "not passed"} on commit ${shortSha(gate.sha)}`;
  const later = attempt !== undefined && attempt.number > 1;
  const earlier = later ? earlierLine(facts.earlier, mask) : undefined;
  const red = later && facts.earlier !== undefined ? redThenGreenLine(facts.earlier, attempt.number, mask) : undefined;
  return [fixer, reviewer, sonar, ...(earlier === undefined ? [] : [earlier]), ...(red === undefined ? [] : [red])].map((line) => `- ${line}`);
}

/** A short summary in plain words, before the table. Only the crew's own words and checked values go into it. */
function summary(facts: CardFacts, mask: Mask): string[] {
  return [
    "**What SonarQube found**",
    "",
    ...foundLines(facts, mask),
    "",
    "**What changed**",
    "",
    changedLine(facts.guards),
    "",
    "**Who did what**",
    "",
    ...whoLines(facts, mask),
    "",
    "**How it was checked**",
    "",
    "Each floor the crew checked is a row in the table below, in the order it checked them.",
  ];
}

function footer(facts: CardFacts): string {
  const attempt = facts.attempt === undefined ? `Attempt ${NOT_RECORDED}.` : `Attempt ${facts.attempt.number} of ${facts.attempt.of}.`;
  return ["**Crew details**", "", `${attempt} Job key: \`${safeKey(facts.jobKey)}\``].join("\n");
}

/** The card when its facts could not be read: the first line, a note and the footer. */
export function minimalCard(facts: CardFacts, mask: Mask): string {
  return [firstLine(facts, mask), "", "The facts of this decision were not recorded.", "", closingLine(facts), "", footer(facts)].join("\n");
}

/**
 * The pull request body: the issue, a short summary in plain words, one row per floor in the order the crew checked
 * them, a closing line and the crew details.
 * Only the crew's own words carry Markdown. Every value is masked, has its local paths hidden, is escaped and cut.
 */
export function pullRequestBody(facts: CardFacts, mask: Mask): string {
  const value = (text: string): string => plain(limitText(hidePaths(mask(text)), MAX_CELL_BYTES));
  const table = ["| Floor | Result | Detail |", "|---|---|---|", ...rowsOf(facts, value, mask).map((row) => `| ${row.join(" | ")} |`)];
  const body = [firstLine(facts, mask), "", ...summary(facts, mask), "", ...table, "", closingLine(facts), "", footer(facts)].join("\n");
  return [...body].length <= MAX_CARD_CHARS ? body : minimalCard(facts, mask);
}
