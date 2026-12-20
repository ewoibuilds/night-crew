import { CHANGE_KINDS, type AutonomyTable } from "../config/autonomy.js";
import { STOP_EXIT_CODES } from "../domain/stop-reasons.js";
import { MAIN_RED_FIX, mergeSwitchWords } from "../process/hold-merges.js";
import { CREW_NAME } from "../report/crew-name.js";
import type { ReportFacts, ReportSectionId } from "../report/morning-report.js";
import type { CutRule, Line, SlackContent } from "./blocks.js";

/**
 * One builder per kind. Every word in a lead, a heading or a label is the crew's own; every value from a service, a
 * repo or the log goes into a line, a field or the fact, where `buildBlocks` masks, hides paths and escapes it.
 */

/** A critical message: what happened in one bold line, the detail, and a prepared fix when the crew has one. */
export function criticalContent(lead: string, fact: string, detail: readonly Line[], fix?: readonly string[]): SlackContent {
  return {
    severity: "critical",
    fact,
    parts: [
      { type: "lines", heading: lead, lines: detail },
      ...(fix === undefined || fix.length === 0 ? [] : [{ type: "fix" as const, lines: fix }]),
    ],
  };
}

/** At most this many issue lines in a grouped critical message; the rest are counted. */
export const GROUP_LINES = 10;

/** The kinds sent for one job each. Several of one kind that come due in one pass go out as one message. */
export type JobAlertKind = "critical_over_limits" | "critical_not_fixed";

/** The title of a grouped message, with the count. */
export const GROUP_TITLES: Readonly<Record<JobAlertKind, (count: number) => string>> = {
  critical_over_limits: (count) => `${count} critical issues are over the limits`,
  critical_not_fixed: (count) => `${count} critical issues could not be fixed`,
};

/**
 * Several critical issues of one kind in one message: the title with the count, then at most `GROUP_LINES` lines
 * (`SEVERITY rule in file`), then "and N more". The title is the crew's own words; the lines are masked by `buildBlocks`.
 */
export function criticalGroupContent(title: string, lines: readonly string[]): SlackContent {
  const shown = lines.slice(0, GROUP_LINES);
  const more = lines.length - shown.length;
  const first = lines[0] ?? "";
  return {
    severity: "critical",
    title,
    fact: lines.length > 1 ? `${first} and ${lines.length - 1} more` : first,
    parts: [{ type: "lines", heading: `${title}.`, lines: [...shown, ...(more > 0 ? [`and ${more} more`] : [])] }],
  };
}

export interface SummaryFacts {
  readonly round: number;
  /** Jobs of this run by state. */
  readonly jobs: Readonly<Record<string, number>>;
  readonly pullRequests: number;
  readonly merges: number;
  readonly usedUp: readonly string[];
  readonly criticalLines: number;
  readonly backlog: number;
  readonly heldBack: number;
  /** Jobs of this run the merge switch held for a person, from the store. */
  readonly mergesHeld: number;
  /** Issues found again this run while an earlier pull request still covered them. Shown only when more than zero. */
  readonly alreadyHadPr?: number;
}

/**
 * What may be cut to fit, in order: What went wrong from its oldest line, then Tokens and value, SonarQube, What went
 * well and Follow-ups. Needs you, Done and Night health are never cut.
 */
const REPORT_CUTS: Partial<Readonly<Record<ReportSectionId, CutRule>>> = {
  wrong: { rank: 1, from: "start" },
  tokens: { rank: 2, from: "end" },
  sonar: { rank: 3, from: "end" },
  well: { rank: 4, from: "end" },
  follow: { rank: 5, from: "end" },
};

/**
 * The report at a stop, from the report's facts, never from its Markdown. Only a `window_closed` stop is the Morning
 * Report; any other is a stop report named by its reason. Critical when the night had a critical item, a warning when
 * jobs were parked, info when jobs were held for a person, else ok. The headline is the fact line, Needs you comes right
 * after At a glance and is never cut, and the last part names the dashboard file, and the morning briefing when one was made.
 */
export function reportContent(facts: ReportFacts, reason: string, file: string, voiceNote?: string): SlackContent {
  const known = Object.hasOwn(STOP_EXIT_CODES, reason);
  const title = reason === "window_closed" ? `${CREW_NAME}: Morning Report` : known ? `${CREW_NAME} stop report: ${reason}` : `${CREW_NAME} stop report`;
  const dashboard = `The dashboard of this night: runs/${file.replace(/\.md$/u, ".html")}`;
  return {
    severity: facts.critical > 0 ? "critical" : facts.parked > 0 ? "warning" : facts.held > 0 ? "info" : "ok",
    title,
    fact: facts.headline,
    parts: [
      { type: "fields", heading: "At a glance", fields: facts.glance },
      ...facts.sections.map(({ id, title: heading, lines }) => {
        const cut = REPORT_CUTS[id];
        return { type: "lines" as const, heading, lines, ...(cut === undefined ? {} : { cut }) };
      }),
      // A part of its own with no cut rule, so a cut never takes it.
      { type: "lines", lines: [dashboard, ...(voiceNote === undefined ? [] : [`The morning briefing: runs/${voiceNote}`])] },
    ],
    cutNote: `Cut to fit Slack: the full report is in runs/${file}.`,
  };
}

/** What a person does when the model cannot be reached. */
export const MODEL_SIGN_IN_FIX = "Sign in again as the nightcrew user (`claude auth login`), then check `tirion providers show claude-plan`.";

/** Once per outage of the model. Every word is the crew's own: Tirion's text never reaches it. */
export function modelUnavailableContent(since: string, probeMinutes: number): SlackContent {
  return criticalContent("The model is not reachable: the crew's Claude sign-in may have been lost.", `not reachable since ${since}`, [
    MODEL_SIGN_IN_FIX,
    `The crew checks again every ${probeMinutes} minutes and goes on by itself.`,
  ]);
}

/** Once when a probe reaches the model again after an outage. */
export function modelReachableContent(since: string, until: string, minutes: number): SlackContent {
  return {
    severity: "info",
    fact: "The model is reachable again",
    parts: [{ type: "lines", lines: [`The model was not reachable for ${minutes} min, from ${since} to ${until}.`, "The night goes on from its next job."] }],
  };
}

/** Once at the start of an outage of SonarQube or GitHub. The crew's own words only. */
export function serviceOutageContent(service: string, since: string): SlackContent {
  return {
    severity: "warning",
    fact: `${service} is not answering`,
    parts: [{ type: "lines", lines: [`${service} is not answering; the crew is waiting and will carry on by itself.`, `Since ${since}. No job starts and nothing merges until it answers.`] }],
  };
}

/** Once when a probe gets an answer again. */
export function serviceBackContent(service: string, since: string, until: string, minutes: number, probes: number): SlackContent {
  return {
    severity: "info",
    fact: `${service} answers again`,
    parts: [{ type: "lines", lines: [`${service} did not answer for ${minutes} min, from ${since} to ${until} (${probes} probes); the crew waited and carried on.`] }],
  };
}

/** Once when the crew lifts the merge hold it set because main's gate could not be read. */
export function mergesReleasedContent(reading: string): SlackContent {
  return {
    severity: "info",
    fact: "merges allowed again",
    parts: [{ type: "lines", lines: [`Main's gate was read again: ${reading}.`, "The crew had held merges only because the gate could not be read, so it deleted its own state/HOLD_MERGES."] }],
  };
}

/** Main's gate as the crew read it at the start of a night. */
export interface MainGateAtStartFacts {
  /** The gate's status, or why it was not read. */
  readonly gate: string;
  readonly sha: string | null;
  /** True when the crew turned the switch on because main's gate is red. */
  readonly heldByCrew: boolean;
}

/**
 * Sent once when a new run starts, and once when a start first continues a run: whether the night is new or continued
 * and when its window ends, the merge switch as read at the start, main's gate, and the autonomy table the night runs
 * with. The switch is read again at every merge, so it can change during the night.
 */
export function nightStartContent(
  holdMerges: boolean,
  autonomy: AutonomyTable,
  main?: MainGateAtStartFacts,
  modelReachable?: boolean,
  night?: string,
): SlackContent {
  const switchWords = mergeSwitchWords(holdMerges);
  const mainGate = main === undefined ? [] : [{ label: "Main's gate", value: main.sha === null ? main.gate : `${main.gate} at ${main.sha}` }];
  const model =
    modelReachable === undefined ? [] : [{ label: "Model", value: modelReachable ? "reachable" : "not reachable, the night waits for it" }];
  const heldByCrew = main?.heldByCrew === true;
  return {
    severity: heldByCrew || modelReachable === false ? "warning" : "info",
    fact: switchWords,
    parts: [
      ...(night === undefined ? [] : [{ type: "lines" as const, lines: [night] }]),
      { type: "fields", fields: [{ label: "Merge switch", value: `${switchWords} (state/HOLD_MERGES ${holdMerges ? "present" : "absent"})` }, ...mainGate, ...model] },
      ...(heldByCrew
        ? [
            { type: "lines" as const, lines: [`Main's gate is ${main?.gate ?? ""} at ${main?.sha ?? ""}; the crew turned merges off for this night and later ones.`] },
            { type: "fix" as const, lines: [MAIN_RED_FIX] },
          ]
        : []),
      { type: "lines", heading: "Autonomy by kind of change", lines: CHANGE_KINDS.map((kind) => `${kind}: ${autonomy[kind]}`) },
    ],
  };
}

export interface ProbeCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly text: string;
  /** About a credential or a permission: its failure is critical. */
  readonly credential: boolean;
}

/** One line per check, then the count. Ok when all pass, critical when a credential check fails, else a warning. */
export function probeContent(checks: readonly ProbeCheck[]): SlackContent {
  const failed = checks.filter(({ ok }) => !ok);
  const count = failed.length === 0 ? `All ${checks.length} checks passed` : `${failed.length} of ${checks.length} checks failed`;
  const names = failed.length === 0 ? "" : `: ${failed.map(({ name }) => name).join(", ")}`;
  return {
    severity: failed.length === 0 ? "ok" : failed.some(({ credential }) => credential) ? "critical" : "warning",
    fact: count,
    parts: [
      { type: "lines", lines: checks.map(({ name, ok, text }) => ({ emoji: ok ? ":white_check_mark:" : ":x:", bold: name, text })) },
      { type: "lines", lines: [`${count}${names}`] },
    ],
  };
}

const PARKED_STATES = ["PARKED", "QUARANTINED"] as const;

/**
 * Critical when the hour had a critical line, a warning when jobs were parked or a limit was used up, info when jobs
 * were held for a person, else ok.
 */
export function summaryContent(facts: SummaryFacts): SlackContent {
  const states = Object.entries(facts.jobs).map(([state, jobs]) => `${state} ${jobs}`);
  const parked = PARKED_STATES.reduce((sum, state) => sum + (facts.jobs[state] ?? 0), 0);
  const held = facts.jobs["HELD_FOR_PERSON"] ?? 0;
  const severity = facts.criticalLines > 0 ? "critical" : parked > 0 || facts.usedUp.length > 0 ? "warning" : held > 0 ? "info" : "ok";
  const critical = `${facts.criticalLines} critical ${facts.criticalLines === 1 ? "line" : "lines"}`;
  return {
    severity,
    fact: `round ${facts.round}, ${facts.merges} merged, ${parked} parked, ${critical}`,
    parts: [
      {
        type: "fields",
        fields: [
          { label: "Round", value: String(facts.round) },
          { label: "Jobs by state", value: states.length === 0 ? "none" : states.join(", ") },
          { label: "Pull requests", value: String(facts.pullRequests) },
          { label: "Merges", value: String(facts.merges) },
          ...(facts.mergesHeld > 0 ? [{ label: "Merges held", value: `${facts.mergesHeld} (switch on)` }] : []),
          ...((facts.alreadyHadPr ?? 0) > 0 ? [{ label: "Already had a pull request", value: String(facts.alreadyHadPr) }] : []),
          { label: "Limits used up", value: facts.usedUp.length === 0 ? "none" : facts.usedUp.join(", ") },
          { label: "Critical lines this hour", value: String(facts.criticalLines) },
          { label: "Slack backlog", value: `${facts.backlog}, repeats held back: ${facts.heldBack}` },
        ],
      },
    ],
  };
}
