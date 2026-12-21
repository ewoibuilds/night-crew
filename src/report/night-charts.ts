import { AGENT_HANDOFF } from "../domain/agent-handoffs.js";
import { prNumberOf, pullRequestUrl, type LinkSettings } from "../domain/links.js";
import type { ParkReason } from "../domain/states.js";
import { MAIN_RED_FIX } from "../process/hold-merges.js";
import type { LogLine } from "../runlog/chain.js";
import {
  endWords,
  isParkReason,
  CONTINUED_RUN,
  duration,
  HELD,
  NOTHING_NEEDS_YOU,
  parkWords,
  stepResultOf,
  stepRan,
  type NeedItem,
  type NightStory,
  type ReportLink,
} from "./night-story.js";
import { oneLine, plural, type ValueText } from "./plain.js";
import { ruleWords } from "./rule-words.js";
import { NO_SWITCHES, switchFacts, type Switches } from "./switches.js";

/** The crew's roles in pipeline order. A lane is drawn only for a role that wrote a line that night. */
export const LANE_ORDER = ["scout", "planner", "fixer", "verifier", "breaker", "reviewer", "supervisor", "sentinel", "watchdog", "reporter"] as const;
export type LaneRole = (typeof LANE_ORDER)[number];

export interface LaneSpan {
  readonly from: number;
  readonly to: number;
  /** The job key as the log wrote it, on one line. */
  readonly job: string;
  readonly rule: string;
  /** Fixed words: a step and how it ended, or how the job ended. */
  readonly result: string;
}

export interface Lane {
  readonly role: LaneRole;
  readonly spans: readonly LaneSpan[];
}

/** One job handed from one role to the next: `from` ends at `fromMs`, `to` starts at `toMs`. */
export interface Handoff {
  readonly job: string;
  readonly from: LaneRole;
  readonly to: LaneRole;
  readonly fromMs: number;
  readonly toMs: number;
}

/** How each job ended, by its last state. */
export interface Outcomes {
  readonly merged: number;
  readonly held: number;
  readonly parked: number;
  readonly skipped: number;
  /** Superseded for any reason but the one below. */
  readonly superseded: number;
  /**
   * Issues found again while an earlier pull request still covered them: no new job, or a job superseded before its
   * push or pull request. Neither parked nor failed.
   */
  readonly alreadyHadPr: number;
  readonly open: number;
  /** Parked and quarantined jobs by reason, most first. */
  readonly parkedBy: readonly { readonly reason: string; readonly words: string; readonly group: ParkGroup; readonly count: number }[];
}

export type ParkGroup = "model" | "checks" | "branch" | "review" | "safety" | "other";

export interface RuleScore {
  readonly rule: string;
  readonly words: string;
  /** Jobs tried: at least one Fixer attempt. */
  readonly jobs: number;
  /** Jobs never tried: skipped by policy or the limits, superseded, or left before a Fixer attempt. Not failures. */
  readonly skipped: number;
  /** Of the skipped ones, those that ended SKIPPED (by policy or over the limits). */
  readonly skippedByPolicy: number;
  /** Attempts that began, skipped steps left out. */
  readonly attempts: number;
  /** Jobs the crew accepted for merge: merged or held for a person. */
  readonly passed: number;
  readonly merged: number;
  readonly parked: number;
  readonly refusals: number;
  readonly gateFails: number;
  /** Merged over tried jobs, only when a job was tried. */
  readonly successRate?: number;
}

/** What the Success cell says for a rule with no tried job. */
export const notTriedWords = ({ skipped, skippedByPolicy }: Pick<RuleScore, "skipped" | "skippedByPolicy">): string =>
  skipped > 0 && skippedByPolicy === skipped ? "skipped by policy" : "not tried";

/** Steps that show a Fixer attempt on a job. */
const TRIED_STEPS: ReadonlySet<string> = new Set(["begin_attempt", "fix"]);
/** Ends only a tried job reaches, for logs that miss the attempt line. */
const TRIED_ENDS: ReadonlySet<string> = new Set(["MERGED", HELD]);

export type SuggestionKind = "pr_only" | "person_reads" | "keep";

/** A suggestion only: the crew never applies one. The rule table decides. */
export interface RuleSuggestion {
  readonly kind: SuggestionKind;
  readonly rule: string;
  readonly file?: string;
  /** What to consider, such as "suggest pr-only for python:S1481 in a.py". */
  readonly advice: string;
  /** The night's figures behind it. */
  readonly evidence: string;
  /** Advice, evidence and the note that the rule table decides, as one line. */
  readonly text: string;
}

const suggestion = (kind: SuggestionKind, rule: string, advice: string, evidence: string, file?: string): RuleSuggestion => ({
  kind,
  rule,
  ...(file === undefined ? {} : { file }),
  advice,
  evidence,
  text: `${advice} (${evidence}; ${RULE_TABLE_NOTE})`,
});

export type FlagLevel = "critical" | "serious" | "warning" | "good";

/** One item of a grouped flag: its label, and its link when there is one. */
export interface FlagEntry {
  readonly label: string;
  readonly url?: string;
}

export interface Flag {
  readonly level: FlagLevel;
  readonly title: string;
  readonly why: string;
  readonly suggestion: string;
  readonly link?: ReportLink;
  /**
   * One entry per item a grouped flag stands for, such as each held pull request, in order. An entry without a URL
   * (no fork in the settings) is shown as plain text, so the card never drops one.
   */
  readonly links?: readonly FlagEntry[];
  /** The Needs-you line this flag was made from, on the first flag made from it, so a page shows the line once. */
  readonly need?: string;
}

/** How often one role handed a job to another, from the night's `agent.handoff` lines. */
export interface HandoffPair {
  readonly from: LaneRole;
  readonly to: LaneRole;
  readonly count: number;
}

export interface NightCharts {
  readonly lanes: readonly Lane[];
  readonly handoffs: readonly Handoff[];
  /** Only recorded handoffs count, in pipeline order of the giving role, then of the taking one. */
  readonly handoffPairs: readonly HandoffPair[];
  readonly outcomes: Outcomes;
  readonly ruleScores: readonly RuleScore[];
  readonly suggestions: readonly RuleSuggestion[];
  readonly flags: readonly Flag[];
  readonly switches: Switches;
}

/** Fixed thresholds for rule suggestions. */
export const SUGGEST = { parkedInFile: 2, refusals: 2, workingJobs: 3 } as const;
/** An outage longer than this is flagged even when it ended. */
export const LONG_OUTAGE_MS = 30 * 60_000;
export const RULE_TABLE_NOTE = "a suggestion only: the table in src/config/autonomy.ts decides";

const PARK_GROUPS: Readonly<Record<ParkReason, ParkGroup>> = {
  attempts_exhausted: "model",
  fixer_budget_cap: "model",
  fixer_runs_used: "model",
  model_refused: "model",
  checks_not_ok: "checks",
  gate_not_ok: "checks",
  gate_unavailable: "checks",
  retest_failed: "checks",
  conflict: "branch",
  head_changed: "branch",
  main_moved: "branch",
  review_changed_files: "review",
  review_undecided: "review",
  git_failed: "safety",
  orphan_alive: "safety",
  permission_denied: "safety",
  unexplained: "safety",
  workflow_changed: "safety",
  worktree_tampered: "safety",
};

/** What a person does about a parked group, by reason, and how urgent it is. Fixed words only. */
export const PARK_ADVICE: Readonly<Record<ParkReason, { readonly level: FlagLevel; readonly suggestion: string }>> = {
  attempts_exhausted: { level: "warning", suggestion: "read the failed candidates; if the rule keeps failing, consider pr-only for it" },
  checks_not_ok: { level: "warning", suggestion: "open the pull request's checks and see which one failed" },
  conflict: { level: "serious", suggestion: "rebase the branch on main by hand or close it" },
  fixer_budget_cap: { level: "warning", suggestion: "check that the Fixer's budget fits the rule" },
  fixer_runs_used: { level: "warning", suggestion: "nothing to do: the job waits for tonight's Fixer runs" },
  gate_not_ok: { level: "warning", suggestion: "read the gate's conditions on SonarQube for that commit" },
  gate_unavailable: { level: "warning", suggestion: "check that SonarQube answers before tonight's start" },
  git_failed: { level: "serious", suggestion: "read git's message in the job's log; remove a stale .lock file in the clone if git names one" },
  head_changed: { level: "serious", suggestion: "check who pushed to the branch, then close or rebuild it" },
  main_moved: { level: "warning", suggestion: "nothing to do: the next night starts from the new main" },
  model_refused: { level: "warning", suggestion: "check the model sign-in and the job's brief" },
  orphan_alive: { level: "serious", suggestion: "stop the leftover process, then run the doctor command" },
  permission_denied: { level: "serious", suggestion: "check the permission the Fixer asked for; never widen it for the crew" },
  retest_failed: { level: "warning", suggestion: "read the retest's output on the pull request" },
  review_changed_files: { level: "serious", suggestion: "inspect the worktree: a read-only review must change nothing" },
  review_undecided: { level: "warning", suggestion: "read the candidate and decide by hand" },
  unexplained: { level: "serious", suggestion: "read the job's log lines and the incident file in runs/" },
  workflow_changed: { level: "serious", suggestion: "check who changed the workflow and why" },
  worktree_tampered: { level: "serious", suggestion: "inspect the kept worktree before anything else runs in it" },
};

const LEVEL_RANK: Readonly<Record<FlagLevel, number>> = { critical: 0, serious: 1, warning: 2, good: 3 };

/**
 * The flags a person checks this morning, most urgent first: every critical and serious one. The headline, the comic's
 * end panel and the voice note's closing line all read them from here, so they never disagree.
 */
export const flagsToCheck = (flags: readonly Flag[]): Flag[] => flags.filter(({ level }) => level === "critical" || level === "serious");

/** The facts the closing line is made from: the flags of Decide this morning and the Needs-you list. */
export interface ClosingFacts {
  readonly charts: { readonly flags: readonly Flag[] };
  readonly needsYou: { readonly empty: boolean; readonly items: readonly { readonly text: string }[] };
  /** What needs a look when nothing needs a person urgently (`NightStory.needsALook`). */
  readonly look?: string;
}

/**
 * The night's last word, from the same flags as the headline: "Nothing needs you. Go get coffee." with none, else the
 * count and the first, which is a critical one when there is one. Without flags (a report made by hand), the Needs-you
 * count says it.
 */
export function closingLine({ charts, needsYou, look }: ClosingFacts): string {
  const check = flagsToCheck(charts.flags);
  const [first] = check;
  if (first === undefined) {
    const urgent = needsYou.empty ? 0 : needsYou.items.length;
    return urgent === 0 ? (look ?? NOTHING_NEEDS_YOU) : `${plural(urgent, "thing")} ${urgent === 1 ? "needs" : "need"} you.`;
  }
  return check.length === 1 ? `One thing to check: ${first.title.toLowerCase()}.` : `${check.length} things to check, first: ${first.title}.`;
}
/** The longest title a critical card gets, cut at a word boundary. */
export const CRITICAL_TITLE_CHARS = 60;

const TRAILING_MARKS = new Set([",", ";", "."]);

/** The text without trailing whitespace, commas, semicolons and full stops, scanned from the end. */
function dropTrailingMarks(text: string): string {
  let end = text.length;
  while (end > 0) {
    const last = text.charAt(end - 1);
    if (!TRAILING_MARKS.has(last) && last.trim() !== "") break;
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * A critical card's title from its Needs-you text: without "Critical: ", up to the first ": ", at most 60 characters
 * cut at a word boundary with "…". "A critical item" only when nothing is left.
 */
export function criticalTitle(text: string): string {
  const rest = text.replace(/^Critical: /u, "");
  const at = rest.indexOf(": ");
  const head = (at < 0 ? rest : rest.slice(0, at)).trim();
  if (head === "") return "A critical item";
  if (head.length <= CRITICAL_TITLE_CHARS) return head;
  const room = head.slice(0, CRITICAL_TITLE_CHARS);
  const space = room.lastIndexOf(" ");
  const cut = dropTrailingMarks(space > 0 ? room.slice(0, space) : room);
  return `${cut}…`;
}

/**
 * A critical card's body for display: without a leading "Critical: " and, when it follows, the card's title with its
 * ": ", the first letter of what is left upper case. A text with neither prefix, or with nothing after them, is kept.
 */
export function criticalBody(text: string, title: string): string {
  const rest = text.replace(/^Critical: /u, "");
  const body = rest.startsWith(`${title}: `) ? rest.slice(title.length + 2) : rest;
  if (body === text) return text;
  const shown = body.trim() === "" ? rest : body;
  return `${shown.charAt(0).toUpperCase()}${shown.slice(1)}`;
}

const STEP = /^[a-z_]{1,30}$/u;
const isLane = (agent: string): agent is LaneRole => (LANE_ORDER as readonly string[]).includes(agent);

/** A span's result in fixed words: how the job ended, or the step and whether it passed. */
function resultOf(line: LogLine): string {
  if (line.event === "job.state") return endWords(line.data?.["state"], line.data?.["park"]);
  const step = line.data?.["step"];
  if (line.event === "step.done" && typeof step === "string" && STEP.test(step)) {
    const how = /: passed\b/u.test(line.result) ? "passed" : /: skipped\b/u.test(line.result) ? "skipped" : /fail|not_ok|refus/u.test(line.result) ? "failed" : "done";
    return `${step.replaceAll("_", " ")} ${how}`;
  }
  return "worked";
}

/** The suggestions a rule's own figures give, at the fixed thresholds. `when` names the span, such as "tonight". */
export function scoreSuggestions(score: RuleScore, when = "tonight"): RuleSuggestion[] {
  const found: RuleSuggestion[] = [];
  if (score.refusals >= SUGGEST.refusals) found.push(suggestion("person_reads", score.rule, `suggest a person reads the next ${score.rule} fix`, `${score.refusals} Reviewer refusals ${when}`));
  if (score.jobs >= SUGGEST.workingJobs && score.merged === score.jobs && score.refusals === 0 && score.gateFails === 0) {
    found.push(suggestion("keep", score.rule, `${score.rule} is working well, keep its mode`, `${score.merged} of ${score.jobs} merged, no refusal, no gate fail`));
  }
  return found;
}

/** The facts behind the night's charts and its decision panel, from the log only. */
export class ChartFacts {
  private readonly lastStates: Map<string, LogLine>;

  constructor(
    private readonly events: readonly LogLine[],
    private readonly story: NightStory,
    private readonly links: LinkSettings = {},
  ) {
    this.lastStates = story.lastStates();
  }

  private ruleOf(job: string): string {
    const line = this.events.findLast(({ job_id: id, event, data }) => id === job && event === "job.state" && data?.["rule"] !== undefined);
    return oneLine(line?.data?.["rule"]);
  }

  /**
   * Who held each job when. From an `agent.handoff` line on, the role it names holds the job until the next handoff,
   * and the lines other roles write meanwhile only lengthen the span. Before a job's first handoff, and in logs written
   * before handoffs were recorded, a role's span lasts from its first line on the job to its last one before another
   * role writes about the job. A restart ends every open span; the lanes go on after it.
   */
  lanes(): { readonly lanes: Lane[]; readonly handoffs: Handoff[] } {
    const spans = new Map<LaneRole, LaneSpan[]>();
    const handoffs: Handoff[] = [];
    const open = new Map<string, { role: LaneRole; from: number; to: number; last: LogLine; held: boolean }>();
    const close = (job: string): { role: LaneRole; to: number } | undefined => {
      const span = open.get(job);
      if (span === undefined) return undefined;
      open.delete(job);
      spans.set(span.role, [...(spans.get(span.role) ?? []), { from: span.from, to: span.to, job, rule: this.ruleOf(job), result: resultOf(span.last) }]);
      return { role: span.role, to: span.to };
    };
    const seen = new Set<LaneRole>();
    for (const line of this.events) {
      const ms = Date.parse(line.time);
      if (Number.isNaN(ms)) continue;
      if (line.event === "crew.start" && line.result === CONTINUED_RUN) {
        for (const job of [...open.keys()]) close(job);
      }
      if (isLane(line.agent)) seen.add(line.agent);
      if (line.job_id === null) continue;
      const job = oneLine(line.job_id);
      const current = open.get(job);
      if (line.event === AGENT_HANDOFF) {
        const from = line.data?.["from"];
        const to = line.data?.["to"];
        if (typeof from !== "string" || typeof to !== "string" || !isLane(from) || !isLane(to)) continue;
        seen.add(from).add(to);
        if (current !== undefined) open.set(job, { ...current, to: ms });
        const ended = close(job);
        handoffs.push({ job, from, to, fromMs: ended?.to ?? ms, toMs: ms });
        open.set(job, { role: to, from: ms, to: ms, last: line, held: true });
        continue;
      }
      if (!isLane(line.agent)) continue;
      if (current !== undefined && (current.role === line.agent || current.held)) {
        open.set(job, { ...current, to: ms, last: current.role === line.agent ? line : current.last });
        continue;
      }
      const ended = close(job);
      if (ended !== undefined && current !== undefined) handoffs.push({ job, from: ended.role, to: line.agent, fromMs: ended.to, toMs: ms });
      open.set(job, { role: line.agent, from: ms, to: ms, last: line, held: false });
    }
    for (const job of [...open.keys()]) close(job);
    const lanes = LANE_ORDER.filter((role) => seen.has(role)).map((role) => ({ role, spans: spans.get(role) ?? [] }));
    return { lanes, handoffs };
  }

  handoffPairs(): HandoffPair[] {
    const counts = new Map<string, HandoffPair>();
    for (const { event, data } of this.events) {
      const from = data?.["from"];
      const to = data?.["to"];
      if (event !== AGENT_HANDOFF || typeof from !== "string" || typeof to !== "string" || !isLane(from) || !isLane(to)) continue;
      const key = `${from}>${to}`;
      counts.set(key, { from, to, count: (counts.get(key)?.count ?? 0) + 1 });
    }
    const rank = (role: LaneRole): number => LANE_ORDER.indexOf(role);
    return [...counts.values()].sort((a, b) => rank(a.from) - rank(b.from) || rank(a.to) - rank(b.to));
  }

  outcomes(): Outcomes {
    const ends = [...this.lastStates.values()];
    const stateCount = (...states: string[]): number => ends.filter(({ data }) => states.includes(String(data?.["state"]))).length;
    const byReason = new Map<string, number>();
    for (const { data } of ends.filter(({ data: found }) => found?.["state"] === "PARKED" || found?.["state"] === "QUARANTINED")) {
      const reason = data?.["state"] === "QUARANTINED" ? "quarantined" : isParkReason(data?.["park"]) ? data["park"] : "other";
      byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
    }
    const parkedBy = [...byReason]
      .map(([reason, count]) => ({
        reason,
        words: reason === "quarantined" ? "quarantined for a person to look at" : (parkWords(reason) ?? "no reason recorded"),
        group: isParkReason(reason) ? PARK_GROUPS[reason] : reason === "quarantined" ? ("safety" as const) : ("other" as const),
        count,
      }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason, "en"));
    const merged = stateCount("MERGED");
    const held = stateCount(HELD);
    const parked = stateCount("PARKED", "QUARANTINED");
    const skipped = stateCount("SKIPPED");
    const already = this.story.alreadyHadPullRequest();
    const superseded = stateCount("SUPERSEDED") - already.jobs;
    // Only jobs that were worked on count as open; a job only found and planned is not an outcome yet.
    const worked = ends.filter(({ data }) => !["DISCOVERED", "PLANNED"].includes(String(data?.["state"]))).length;
    const open = worked - merged - held - parked - skipped - superseded - already.jobs;
    return { merged, held, parked, skipped, superseded, alreadyHadPr: already.issues.length, open, parkedBy };
  }

  ruleScores(): RuleScore[] {
    const rules = new Map<string, Set<string>>();
    for (const [job, line] of this.lastStates) {
      if (["DISCOVERED", "PLANNED"].includes(String(line.data?.["state"]))) continue;
      const rule = this.ruleOf(job);
      rules.set(rule, (rules.get(rule) ?? new Set()).add(job));
    }
    // Only steps that ran count: a step skipped after an earlier failure did no work.
    const steps = this.events.filter((line) => line.event === "step.done" && stepRan(line));
    const attempted = new Set(steps.flatMap(({ job_id: job, data }) => (job !== null && TRIED_STEPS.has(String(data?.["step"])) ? [job] : [])));
    const stateOf = (job: string): string => String(this.lastStates.get(job)?.data?.["state"]);
    return [...rules]
      .map(([rule, jobs]) => {
        const mine = steps.filter(({ job_id: job }) => job !== null && jobs.has(job));
        const of = (step: string): LogLine[] => mine.filter(({ data }) => data?.["step"] === step);
        const ends = [...jobs].map(stateOf);
        const merged = ends.filter((state) => state === "MERGED").length;
        const tried = [...jobs].filter((job) => attempted.has(job) || TRIED_ENDS.has(stateOf(job))).length;
        const untried = [...jobs].filter((job) => !attempted.has(job) && !TRIED_ENDS.has(stateOf(job)));
        return {
          rule,
          words: ruleWords(rule),
          jobs: tried,
          skipped: untried.length,
          skippedByPolicy: untried.filter((job) => stateOf(job) === "SKIPPED").length,
          attempts: of("begin_attempt").length,
          passed: ends.filter((state) => state === "MERGED" || state === HELD).length,
          merged,
          parked: ends.filter((state) => state === "PARKED" || state === "QUARANTINED").length,
          refusals: of("review").filter((line) => stepResultOf(line) === "failed").length,
          gateFails: of("gate").filter((line) => stepResultOf(line) !== "passed").length,
          ...(tried >= 1 ? { successRate: merged / tried } : {}),
        };
      })
      .sort((a, b) => b.jobs - a.jobs || b.skipped - a.skipped || a.rule.localeCompare(b.rule, "en"));
  }

  /** Fixed thresholds; a suggestion is never applied. */
  suggestions(scores: readonly RuleScore[]): RuleSuggestion[] {
    const found: RuleSuggestion[] = [];
    const parkedIn = new Map<string, { rule: string; file: string; jobs: number }>();
    for (const line of this.lastStates.values()) {
      if (line.data?.["state"] !== "PARKED" && line.data?.["state"] !== "QUARANTINED") continue;
      const rule = oneLine(line.data["rule"]);
      const file = oneLine(line.data["file"]);
      const key = `${rule}\n${file}`;
      const entry = parkedIn.get(key) ?? { rule, file, jobs: 0 };
      parkedIn.set(key, { ...entry, jobs: entry.jobs + 1 });
    }
    for (const { rule, file, jobs } of parkedIn.values()) {
      if (jobs >= SUGGEST.parkedInFile) found.push(suggestion("pr_only", rule, `suggest pr-only for ${rule} in ${file}`, `${jobs} jobs parked there tonight`, file));
    }
    for (const score of scores) found.push(...scoreSuggestions(score));
    return found;
  }

  /** The flag of one item that needs you: critical or serious, so the headline and the closing line always name it. */
  private needFlags(item: NeedItem, v: ValueText): Flag[] {
    if (item.kind === "critical") {
      return [{ level: "critical", title: criticalTitle(item.text), why: item.text.replace(/^Critical: /u, ""), suggestion: "read it first: the crew sent it to the critical channel" }];
    }
    if (item.kind === "main_gate") {
      const gate = item.lines?.[0];
      const pr = prNumberOf(gate?.data?.["pr"]);
      const url = pullRequestUrl(this.links, pr);
      const unread = gate?.data?.["when"] === "after_merge" && gate.result === "unavailable";
      const held = gate === undefined || !unread ? undefined : this.story.mainGateHoldWords(gate, v);
      return [
        {
          level: "critical",
          title: held === undefined ? "Main's SonarQube gate is red" : "Main's SonarQube gate could not be read",
          why: held === undefined ? `the gate read ${v(gate?.data?.["status"])}${pr === undefined ? "" : ` after pull request ${pr}`}, so merges are held` : `the gate ${held.words}, so merges are held`,
          suggestion: held?.fix ?? MAIN_RED_FIX,
          ...(url === undefined || pr === undefined ? {} : { link: { label: `pull request ${pr}`, url } }),
        },
      ];
    }
    if (item.kind === "held") {
      // One flag per held pull request, by the job's last line; two or more are one grouped flag.
      const jobs = new Set((item.lines ?? []).map(({ job_id: job }) => job));
      const held = [...this.lastStates].flatMap(([job, line]) => {
        if (!jobs.has(job) || line.data?.["state"] !== HELD) return [];
        const pr = prNumberOf(line.data["pr"]);
        return [{ job, line, pr, url: pullRequestUrl(this.links, pr), bySwitch: line.data["held"] === "switch" }];
      });
      if (held.length >= 2) return [this.heldGroupFlag(held, v)];
      return held.map(({ job, line, pr, url, bySwitch }) => ({
        level: "serious" as const,
        title: pr === undefined ? "A pull request waits for you" : `Pull request ${pr} waits for you`,
        why: `${v(this.ruleOf(job))} in ${v(line.data?.["file"])}: ${bySwitch ? "merges were switched off" : `by policy, ${v(line.data?.["kind"])} changes are pr-only`}`,
        suggestion: "review it and merge or close it",
        ...(url === undefined || pr === undefined ? {} : { link: { label: `pull request ${pr}`, url } }),
      }));
    }
    if (item.kind === "park") {
      return [{ level: "serious", title: "A parked job needs you", why: item.text.replace(/^Needs a person: /u, ""), suggestion: "read the job's lines in the log and decide whether it runs again" }];
    }
    const from = item.outage?.from;
    return [
      {
        level: "serious",
        title: "The model is still unreachable",
        why: from === undefined ? "with no recovery in the log" : `unreachable since ${this.story.clock(new Date(from).toISOString())}, with no recovery in the log`,
        suggestion: "sign in again before tonight's start",
      },
    ];
  }

  /**
   * One serious flag for two or more held pull requests: their count, why they were held, and one entry per pull request
   * in pull-request order, labelled with its rule and file, with its link when there is one. A held job with no pull
   * request number comes last.
   */
  private heldGroupFlag(
    held: readonly { readonly job: string; readonly line: LogLine; readonly pr: number | undefined; readonly url: string | undefined; readonly bySwitch: boolean }[],
    v: ValueText,
  ): Flag {
    const switched = held.filter(({ bySwitch }) => bySwitch).length;
    const why = switched === held.length ? "merges were switched off" : switched === 0 ? "by policy these changes are pr-only" : "pr-only by policy or held by the switch";
    const links = held
      .map(({ job, line, pr, url }) => ({ pr, label: `${pr === undefined ? "a pull request" : `pull request ${pr}`}: ${v(this.ruleOf(job))} in ${v(line.data?.["file"])}`, url }))
      .sort((a, b) => (a.pr ?? Number.POSITIVE_INFINITY) - (b.pr ?? Number.POSITIVE_INFINITY))
      .map(({ label, url }): FlagEntry => (url === undefined ? { label } : { label, url }));
    return { level: "serious", title: `${held.length} pull requests wait for you`, why, suggestion: "review each one and merge or close it", links };
  }

  /**
   * The "Decide this morning" list, most urgent first. Titles and suggestions are fixed words. Every item of the
   * Needs-you list (`needs`) has a critical or serious flag here; the good flag is there only when it is empty.
   */
  flags(v: ValueText, suggestions: readonly RuleSuggestion[]): Flag[] {
    const needs = this.story.needs(v);
    const flags: Flag[] = needs.flatMap((item) => this.needFlags(item, v).map((flag, index) => (index === 0 ? { ...flag, need: item.text } : flag)));
    const stop = this.story.stop();
    if (stop !== undefined && stop.result !== "window_closed") {
      flags.push({ level: "critical", title: "The crew stopped early", why: `it stopped with ${v(stop.result)} at ${this.story.time(stop.time)}`, suggestion: "read the incident file in runs/ and the last lines of the log before tonight's start" });
    }
    const critical = new Set(this.story.criticalJobs().map(({ line }) => line.job_id));
    const person = this.story.personParkJobs();
    const parked = new Map<ParkReason, number>();
    for (const [job, line] of this.lastStates) {
      const park = line.data?.["park"];
      if (line.data?.["state"] === "PARKED" && isParkReason(park) && !critical.has(job) && !person.has(job)) parked.set(park, (parked.get(park) ?? 0) + 1);
    }
    for (const [park, count] of parked) {
      const { level, suggestion } = PARK_ADVICE[park];
      flags.push({ level, title: `${plural(count, "job")} parked: ${parkWords(park) ?? park}`, why: `${plural(count, "job")} ended ${endWords("PARKED", park)}`, suggestion });
    }
    // An outage that did not end is in Needs you; a long one that ended is flagged here.
    for (const outage of this.story.outages()) {
      if (!outage.ended || outage.to - outage.from <= LONG_OUTAGE_MS) continue;
      flags.push({ level: "serious", title: "The model was unreachable for a long time", why: `it was unreachable for ${duration(outage.to - outage.from)}`, suggestion: "sign in again before tonight's start" });
    }
    const streaks = this.story.signInStreaks();
    const streakWords = this.story.signInStreakWords();
    if (streakWords !== undefined) {
      flags.push({
        level: "serious",
        title: "Candidates failed in a row with the same exit code",
        why: `${streakWords}: ${streaks.map(({ text }) => text.replace(/: check the model sign-in\.$/u, "")).join("; ")}`,
        suggestion: "check the model sign-in before tonight",
      });
    }
    for (const found of suggestions.filter(({ kind }) => kind !== "keep")) {
      flags.push({
        level: "warning",
        title: found.kind === "pr_only" ? "A rule keeps parking in one file" : "The Reviewer refused a rule's fixes",
        why: v(found.evidence),
        suggestion: `${v(found.advice)}; ${RULE_TABLE_NOTE}`,
      });
    }
    const look = this.story.needsALook(v);
    if (needs.length === 0 && flags.length === 0 && look !== undefined) flags.push({ level: "warning", title: "Worth a look", why: look.replace(/^Worth a look: /u, ""), suggestion: "read the night's sections before the next night" });
    if (needs.length === 0 && flags.length === 0) flags.push({ level: "good", title: NOTHING_NEEDS_YOU, why: "no critical line, no held pull request, no park for a person and no open outage", suggestion: "nothing to do" });
    return flags.map((flag, index) => ({ flag, index })).sort((a, b) => LEVEL_RANK[a.flag.level] - LEVEL_RANK[b.flag.level] || a.index - b.index).map(({ flag }) => flag);
  }

  all(v: ValueText): NightCharts {
    const { lanes, handoffs } = this.lanes();
    const ruleScores = this.ruleScores();
    const suggestions = this.suggestions(ruleScores);
    const ruleFiles = new Map<string, Set<string>>();
    for (const [job, line] of this.lastStates) {
      if (["DISCOVERED", "PLANNED"].includes(String(line.data?.["state"]))) continue;
      const rule = this.ruleOf(job);
      ruleFiles.set(rule, (ruleFiles.get(rule) ?? new Set()).add(oneLine(line.data?.["file"])));
    }
    const byRule = new Map<string, string>();
    for (const { rule, advice } of suggestions) byRule.set(rule, byRule.has(rule) ? `${byRule.get(rule) ?? ""}; ${advice}` : advice);
    const switches = switchFacts(this.events, this.story.stop(), ruleFiles, byRule);
    return { lanes, handoffs, handoffPairs: this.handoffPairs(), outcomes: this.outcomes(), ruleScores, suggestions, flags: this.flags(v, suggestions), switches };
  }
}

export const EMPTY_CHARTS: NightCharts = {
  lanes: [],
  handoffs: [],
  handoffPairs: [],
  outcomes: { merged: 0, held: 0, parked: 0, skipped: 0, superseded: 0, alreadyHadPr: 0, open: 0, parkedBy: [] },
  ruleScores: [],
  suggestions: [],
  flags: [],
  switches: NO_SWITCHES,
};
