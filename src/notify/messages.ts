import { STOP_EXIT_CODES } from "../domain/stop-reasons.js";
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
}

/** What may be cut to fit, in order: Parked from its oldest line, then Tokens and value, then SonarQube. Never the rest. */
const REPORT_CUTS: Partial<Readonly<Record<ReportSectionId, CutRule>>> = {
  parked: { rank: 1, from: "start" },
  tokens: { rank: 2, from: "end" },
  sonar: { rank: 3, from: "end" },
};

/**
 * The report at a stop, from the report's facts, never from its Markdown. Only a `window_closed` stop is the Morning
 * Report; any other is a stop report named by its reason. Critical when the night had a critical item, a warning when
 * jobs were parked, else ok.
 */
export function reportContent(facts: ReportFacts, reason: string, file: string): SlackContent {
  const known = Object.hasOwn(STOP_EXIT_CODES, reason);
  const title = reason === "window_closed" ? "Morning Report" : known ? `Stop report: ${reason}` : "Stop report";
  const items = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;
  return {
    severity: facts.critical > 0 ? "critical" : facts.parked > 0 ? "warning" : "ok",
    title,
    fact: `${facts.fixed} fixed, ${facts.parked} parked, ${items(facts.critical, "critical item")}`,
    parts: [
      { type: "fields", heading: "At a glance", fields: facts.glance },
      ...facts.sections.map(({ id, title: heading, lines }) => {
        const cut = REPORT_CUTS[id];
        return { type: "lines" as const, heading, lines, ...(cut === undefined ? {} : { cut }) };
      }),
    ],
    cutNote: `Cut to fit Slack: the full report is in runs/${file}.`,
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

/** Critical when the hour had a critical line, a warning when jobs were parked or a limit was used up, else ok. */
export function summaryContent(facts: SummaryFacts): SlackContent {
  const states = Object.entries(facts.jobs).map(([state, jobs]) => `${state} ${jobs}`);
  const parked = PARKED_STATES.reduce((sum, state) => sum + (facts.jobs[state] ?? 0), 0);
  const severity = facts.criticalLines > 0 ? "critical" : parked > 0 || facts.usedUp.length > 0 ? "warning" : "ok";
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
          { label: "Limits used up", value: facts.usedUp.length === 0 ? "none" : facts.usedUp.join(", ") },
          { label: "Critical lines this hour", value: String(facts.criticalLines) },
          { label: "Slack backlog", value: `${facts.backlog}, repeats held back: ${facts.heldBack}` },
        ],
      },
    ],
  };
}
