import { BEHAVIOUR_VERDICTS, type BehaviourVerdict } from "../adapters/types.js";
import { behaviourWords } from "../domain/behaviour.js";
import { criticalJob, isPolicySkippedCritical, type CriticalJob } from "../domain/critical-jobs.js";
import { COVERED_NOTE } from "../domain/job-key.js";
import { commitUrl, issueUrl, prNumberOf, pullRequestUrl, rulePageUrl, shortShaOf, type LinkSettings } from "../domain/links.js";
import { redThenGreenLine } from "../domain/red-attempt.js";
import { fittingReason } from "../domain/shown-reason.js";
import { isCriticalPark, PARK_REASONS, type ParkReason } from "../domain/states.js";
import { hidePaths } from "../notify/blocks.js";
import { MAIN_RED_FIX, MAIN_UNREAD_FIX } from "../process/hold-merges.js";
import type { LogLine } from "../runlog/chain.js";
import { isPickReason, NOTHING_TO_RANK, PICK_REASON_WORDS, type PickReason } from "../store/rankings.js";
import { localTime } from "./local-time.js";
import { oneLine, plural, type ValueText } from "./plain.js";
import { ruleWords } from "./rule-words.js";

/** The Planner's sign-off: what the model ranked and why the first job went first, or why the rules alone ranked. */
export function plannerSignOff({ ranked, first, rulesOnly }: NonNullable<CrewTally["planner"]>): string {
  if (first === undefined) return `Planner (Omega): ranked by rules only: ${rulesOnly?.reason ?? NOTHING_TO_RANK}.`;
  const lead = `Planner (Omega, model-ranked): ranked ${plural(ranked, "job")}; first ${first.rule} in ${first.file} because ${PICK_REASON_WORDS[first.reason]}`;
  if (rulesOnly === undefined) return `${lead}.`;
  return `${lead}; ranked by rules only in ${plural(rulesOnly.rounds, "round")}: ${rulesOnly.reason}.`;
}

/** The result of a `crew.start` line that begins a new run. */
export const NEW_RUN = "new run";

/** The result of a `crew.start` line that goes on with an interrupted run. */
export const CONTINUED_RUN = "continued run";

/** A job that ended SUPERSEDED because another job's pull request already covers its issue. */
export const isCoveredEnd = (line: LogLine): boolean => line.data?.["state"] === "SUPERSEDED" && line.data["note"] === COVERED_NOTE;

export const NOT_FINISHED: ReadonlySet<string> = new Set(["PARKED", "QUARANTINED", "SUPERSEDED", "SKIPPED"]);

/** A job held for a person is neither a failure nor a warning: its pull request waits for a decision. */
export const HELD = "HELD_FOR_PERSON";

export const LIMIT_NAMES: Readonly<Record<string, string>> = {
  jobs: "jobs",
  fixerRuns: "Fixer runs",
  pullRequests: "pull requests",
  merges: "merges",
};

export const NOTHING_NEEDS_YOU = "Nothing needs you. Go get coffee.";

/** The steps that check a candidate: a failed one is worth a look even when a later attempt fixed it. */
const CHECK_STEPS: ReadonlySet<string> = new Set(["fingerprint", "verify", "break", "analyse", "review", "gate", "retest", "merge_check"]);
export const NOTHING_WENT_WRONG = "Nothing went wrong that the log shows.";
export const NOTHING_WENT_WELL = "Nothing the log shows went well enough to list.";
export const NO_FOLLOW_UPS = "None.";
export const NOT_RECORDED = "not recorded";

/** Lines that say the crew is awake. They never end a wait. */
const ALIVE = "crew.alive";

/**
 * What each role did tonight, as figures from the log. The written sign-offs and the spoken morning briefing are both
 * worded from it. A role with nothing in the log is left out.
 */
export interface CrewTally {
  /** `open` is left out when the count was not recorded, `picked` when no plan step ran. */
  readonly scout?: { readonly open?: number; readonly picked?: number };
  /**
   * From the `planner.rank` lines. `ranked` counts the jobs the model ranked over the night, and `first` is the first
   * pick of the first model-ranked round. `rulesOnly` names the rounds the rules alone ranked for a reason other than
   * having nothing to rank, with the newest such reason.
   */
  readonly planner?: {
    readonly ranked: number;
    readonly first?: { readonly rule: string; readonly file: string; readonly reason: PickReason };
    readonly rulesOnly?: { readonly rounds: number; readonly reason: string };
  };
  readonly fixer?: { readonly attempts: number; readonly passed: number };
  readonly reviewer?: { readonly reviewed: number; readonly refused: number };
  /**
   * `ran` counts the candidates a behaviour check ran for, `steps` the break steps that ran at all, `broken` the
   * candidates it failed because a base test that passed on the base failed on them.
   */
  readonly breaker?: { readonly ran: number; readonly steps: number; readonly broken?: number };
  readonly verifier?: { readonly commits: number };
  readonly supervisor?: { readonly merged: number; readonly held: number };
  /** `down` is 0 when the Watchdog only saw the crew alive. */
  readonly watchdog?: { readonly down: number };
}

/** Why a job was parked, in plain words. The record type makes a new park reason need its words. */
const PARK_WORDS: Readonly<Record<ParkReason, string>> = {
  attempts_exhausted: "every candidate failed",
  checks_not_ok: "the pull request's checks did not pass",
  conflict: "the branch conflicts with main",
  fixer_budget_cap: "Tirion's budget cap was reached",
  fixer_runs_used: "no Fixer run was left tonight",
  gate_not_ok: "the SonarQube gate did not pass",
  gate_unavailable: "the SonarQube gate could not be read",
  git_failed: "a git command failed",
  head_changed: "the branch was not at the commit the crew expected",
  main_moved: "main moved and the branch could not follow",
  model_refused: "the model could not be reached for this job twice in a row",
  orphan_alive: "a process from an earlier attempt was still alive",
  permission_denied: "a permission was denied",
  retest_failed: "the retest after an update failed",
  review_changed_files: "files changed during a read-only review",
  review_undecided: "the Reviewer could not decide",
  unexplained: "the crew found a state it could not explain",
  workflow_changed: "the job's workflow changed",
  worktree_tampered: "the worktree was not the one the crew made",
};

const STATE_WORDS: Readonly<Record<string, string>> = { PARKED: "parked", QUARANTINED: "quarantined", SKIPPED: "skipped", SUPERSEDED: "superseded" };

export const isParkReason = (value: unknown): value is ParkReason => (PARK_REASONS as readonly unknown[]).includes(value);

/** Why a job was parked, in plain words, or undefined for a reason the crew does not know. */
export const parkWords = (park: unknown): string | undefined => (isParkReason(park) ? PARK_WORDS[park] : undefined);

/** How a job ended, in plain words: "parked because every candidate failed", never `PARKED(attempts_exhausted)`. */
export function endWords(state: unknown, park: unknown): string {
  if (state === "PARKED") return isParkReason(park) ? `parked because ${PARK_WORDS[park]}` : "parked";
  if (state === "QUARANTINED") return "quarantined for a person to look at";
  if (state === "SKIPPED") return "skipped";
  if (state === "SUPERSEDED") return "superseded";
  if (state === HELD) return "held for a person";
  if (state === "MERGED") return "merged";
  return "still open";
}

/** Three or more failed candidates with one reason within this span are one streak. */
const STREAK_MS = 30 * 60_000;
const STREAK_MIN = 3;

/** A time of day in UTC, such as 01:10. */
export const utcClock = (ms: number): string => new Date(ms).toISOString().slice(11, 16);

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
  return minutes >= 1 ? `${minutes} min` : `${Math.round(ms / 1000)} s`;
}

/** At most `shown` names, then how many more. */
export const shortList = (names: readonly string[], shown: number): string =>
  names.length <= shown ? names.join(", ") : `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;

/** `githubactions:S8541, S8544`: a prefix shared with the rule before is written once. */
export const sharedPrefix = (rules: readonly string[]): string[] =>
  rules.map((rule, index) => {
    const prefix = rule.includes(":") ? rule.slice(0, rule.indexOf(":") + 1) : "";
    return index > 0 && prefix !== "" && rules[index - 1]?.startsWith(prefix) === true ? rule.slice(prefix.length) : rule;
  });

const capital = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** At most `chars` characters of a value, for a sentence that must stay short. */
const short = (text: string, chars: number): string => {
  const all = [...text];
  return all.length <= chars ? text : `${all.slice(0, chars - 3).join("")}...`;
};

/** The first line of a note, when the line has one. */
export function noteOf({ data }: LogLine): string | undefined {
  if (data?.["note"] === undefined) return undefined;
  return (String(data["note"]).split("\n", 1)[0] ?? "").trim();
}

/** A link a report may print. Every one is built from pattern-checked values and the crew's settings. */
export interface ReportLink {
  readonly label: string;
  readonly url: string;
}

/** One line of the report: crew words and values from the log, unescaped, and the links that go with it. */
export interface ReportItem {
  readonly text: string;
  readonly links?: readonly ReportLink[];
}

/** One merged job, with what the log recorded about it. A value the log does not hold is left out. */
export interface ReportChange {
  readonly jobId: string | null;
  /** The pull request as the log wrote it, and its number when it is a valid one. */
  readonly prText: string;
  readonly pr?: number;
  readonly prUrl?: string;
  /** The merge commit, short. */
  readonly commit?: string;
  readonly commitUrl?: string;
  readonly rule: string;
  readonly ruleWords: string;
  readonly file: string;
  readonly line?: number;
  readonly issue?: string;
  readonly issueUrl?: string;
  readonly rulePageUrl?: string;
  /** UTC. */
  readonly mergedAt: string;
  readonly candidate?: { readonly number: number; readonly of: string };
  /** Why the candidate before the merged one failed, when it did. */
  readonly candidateFailed?: string;
  /** The commit of that candidate, when the `decide` line recorded it. */
  readonly candidateFailedSha?: string;
  /** The branch was updated to the latest main and retested before the merge. */
  readonly updated: boolean;
  /** The behaviour verdict in words. */
  readonly behaviour: string;
  /** The Breaker's notes on that verdict, when they were recorded and pass the reason filter. */
  readonly behaviourNote?: string;
}

export type TimelineKind = "start" | "merge" | "park" | "critical" | "restart" | "wait" | "outage" | "stop";

/** A point or a span on the night's strip, in UTC milliseconds. */
export interface TimelinePoint {
  readonly ms: number;
  readonly kind: TimelineKind;
  /** Crew words and values, unescaped. */
  readonly label: string;
  readonly endMs?: number;
  readonly pr?: number;
  readonly wait?: "pacing" | "scout" | "model" | "service" | "cooldown";
  /** For an outage of SonarQube or GitHub: the service. Absent for the model. */
  readonly service?: string;
}

/** How the night went, for the headline's voice. */
export type NightTone = "critical" | "cut_short" | "did_nothing" | "recovered" | "rough" | "clean";

export interface ParkedGroup {
  readonly result: string;
  readonly state: string;
  readonly park: ParkReason | undefined;
  readonly reason: string;
  readonly note: string;
  readonly files: string[];
  readonly rules: string[];
  readonly count: number;
}

export function parkedGroupText({ result, reason, note, files, rules, count }: ParkedGroup, v: ValueText): string {
  if (count === 1) return `${v(result)} ${v(rules[0])} in ${v(files[0])}: ${v(note)}`;
  const where = `${plural(files.length, "file")} (${v(shortList(files, 3))})`;
  return `${v(result)}: ${count} issues in ${where}, rules ${v(shortList(sharedPrefix(rules), 5))}: ${v(reason)}`;
}

/** A continued start: when the crew stopped, and the step it picked up from, when it got that far. */
export interface Restart {
  readonly time: string;
  readonly stoppedAt: unknown;
  readonly crashed: boolean;
  readonly resumed?: { readonly time: string; readonly number: unknown; readonly of: unknown; readonly step: unknown; readonly round: unknown };
}

/** Three or more failed candidates in a row with one reason. `code` is the exit code, when the reason names one. */
export interface FailureStreak {
  readonly count: number;
  readonly code?: string;
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

export interface Outage {
  readonly from: number;
  readonly to: number;
  /** False when the log has no `model.reachable` line after it. */
  readonly ended: boolean;
}

/** An outage of SonarQube or GitHub, from its `outage.started` line to its `outage.ended` line. */
export interface ServiceOutage extends Outage {
  readonly service: string;
}

export interface WaitSpan {
  readonly kind: "pacing" | "scout" | "model" | "service" | "cooldown" | "idle";
  readonly from: number;
  readonly to: number;
}

/** Lines after which the crew waited, by kind. */
const WAIT_KINDS: Readonly<Record<string, WaitSpan["kind"]>> = {
  "round.wait": "pacing",
  "limit.reached": "pacing",
  "scout.wait": "scout",
  "model.wait": "model",
  "outage.wait": "service",
  "http.limited": "service",
  "circuit.cooldown": "cooldown",
  "crew.idle": "idle",
};

/**
 * The night as the log tells it, in structured form. Values stay as the log wrote them, on one line and unescaped; each
 * renderer (Markdown, Slack, HTML) escapes them its own way. Nothing here reads the store or a service.
 */
export class NightStory {
  private readonly times: readonly number[];

  constructor(
    private readonly events: readonly LogLine[],
    private readonly timeZone: string | undefined,
    private readonly links: LinkSettings = {},
  ) {
    this.times = events.map(({ time }) => Date.parse(time));
  }

  named(event: string): LogLine[] {
    return this.events.filter((line) => line.event === event);
  }

  /** A time in the local zone with its name, or `an unknown time`. */
  time(utc: unknown): string {
    return typeof utc === "string" && !Number.isNaN(Date.parse(utc)) ? localTime(utc, this.timeZone) : "an unknown time";
  }

  /** A local time of day without the zone's name, such as 03:12. The report names the zone once. */
  clock(utc: unknown): string {
    return this.time(utc).split(" ", 1)[0] ?? "";
  }

  /** The first and the last time in the log, when it has any. */
  window(): { readonly startMs: number; readonly endMs: number } | undefined {
    const known = this.times.filter((ms) => !Number.isNaN(ms));
    const [startMs] = known;
    const endMs = known.at(-1);
    return startMs === undefined || endMs === undefined ? undefined : { startMs, endMs };
  }

  /** The last `job.state` line of each job. */
  lastStates(): Map<string, LogLine> {
    const states = new Map<string, LogLine>();
    for (const line of this.named("job.state")) if (line.job_id !== null) states.set(line.job_id, line);
    return states;
  }

  private stateOf = (line: LogLine): string => String(line.data?.["state"]);

  /** The data of each `step` line of one job, in order. */
  stepData(job: string, step: string): NonNullable<LogLine["data"]>[] {
    return this.named("step.done").flatMap(({ job_id: id, data }) => (id === job && data?.["step"] === step ? [data] : []));
  }

  /** The rule and file of a job, from its newest `job.state` line that names them. */
  private where(job: string | null): { readonly rule: string; readonly file: string } {
    const line = this.named("job.state").findLast(({ job_id: id, data }) => id === job && data?.["file"] !== undefined);
    return { rule: oneLine(line?.data?.["rule"]), file: oneLine(line?.data?.["file"]) };
  }

  /** The issue's line, when any line of the job recorded it. */
  private lineOf(job: string | null): number | undefined {
    if (job === null) return undefined;
    const found = this.events.findLast(({ job_id: id, data }) => id === job && typeof data?.["line"] === "number");
    const value = found?.data?.["line"];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
  }

  /** The last behaviour verdict of each job, from its `break` steps. */
  behaviours(): Map<string, string> {
    const found = new Map<string, string>();
    for (const { job_id: job, data } of this.named("step.done")) {
      if (job !== null && data?.["step"] === "break" && typeof data["behaviour"] === "string") found.set(job, data["behaviour"]);
    }
    return found;
  }

  /**
   * The notes of a job's last `break` step, when they pass the reason filter. The log is masked when written, so nothing
   * is masked again here, and a closing full stop is dropped.
   */
  private behaviourNote(job: string | null): string | undefined {
    const notes = job === null ? undefined : this.stepData(job, "break").at(-1)?.["behaviour_notes"];
    if (typeof notes !== "string" || hidePaths(notes) !== notes) return undefined;
    return fittingReason(notes, (text) => text)?.replace(/\.$/u, "");
  }

  private merged(): LogLine[] {
    return this.named("job.state").filter((line) => this.stateOf(line) === "MERGED");
  }

  counts(): { readonly fixed: number; readonly prs: number; readonly parked: number; readonly held: number } {
    const merged = this.merged();
    const last = [...this.lastStates().values()].map(this.stateOf);
    return {
      fixed: new Set(merged.map(({ job_id: job }) => job)).size,
      prs: new Set(merged.map(({ data }) => data?.["pr"]).filter((pr) => pr !== undefined && pr !== null)).size,
      parked: last.filter((state) => state === "PARKED" || state === "QUARANTINED").length,
      held: last.filter((state) => state === HELD).length,
    };
  }

  /** Lines with one cause, the same job and the same first line of note, are one group. */
  criticalGroups(keep: (line: LogLine) => boolean = () => true): LogLine[][] {
    const groups = new Map<string, LogLine[]>();
    this.events
      .filter((line) => line.critical === true && keep(line))
      .forEach((line, index) => {
        const note = noteOf(line);
        const key = note === undefined || note === "" ? `#${index}` : `${line.job_id ?? ""}\n${note}`;
        groups.set(key, [...(groups.get(key) ?? []), line]);
      });
    return [...groups.values()];
  }

  /**
   * What a critical line says, in the crew's plain words and never by its event name: "the model could not be reached".
   * The line's job, time and detail are added by the caller.
   */
  lineWords({ event, result, data }: LogLine, v: ValueText): string {
    if (event === "merges.held_by_crew") return heldByCrewWords(data, v);
    const words = LINE_WORDS[event];
    if (words !== undefined) return words;
    if (event === "crew.stop") return `the crew stopped with ${v(result)}`;
    if (event === "job.state") return result === "UNKNOWN" ? "a job reached a state the crew does not know" : `a job was ${endWords(data?.["state"], data?.["park"])}`;
    return "the crew marked a line as critical";
  }

  /** " for an unused local variable in a.py" when the line names its rule and file, else nothing. */
  private aboutWords({ data }: LogLine, v: ValueText): string {
    return data?.["file"] === undefined ? "" : ` for ${v(ruleWords(oneLine(data["rule"])))} in ${v(data["file"])}`;
  }

  /** The first line of a critical line's note, or for a stalled job how long it did not move and where. */
  private detailOf(line: LogLine, v: ValueText): string | undefined {
    const { event, result, data } = line;
    if (event === "job.stalled") return `no change for ${v(data?.["minutes"])} min at ${v(data?.["step"])}`;
    if (event === "invariant.broken") return v(short(oneLine(result), 160));
    const note = noteOf(line);
    return note === undefined || note === "" ? undefined : v(note);
  }

  /** One critical group as one line in plain words: "The model could not be reached for ... in a.py at 03:12 EAT: ...". */
  criticalText(group: readonly LogLine[], v: ValueText): string {
    const [first] = group;
    if (first === undefined) return "";
    const words = group.map((line) => this.lineWords(line, v)).join(", then ");
    const detail = this.detailOf(first, v);
    return `${capital(words)}${this.aboutWords(first, v)} at ${this.time(first.time)}${detail === undefined ? "" : `: ${detail}`}`;
  }

  /**
   * Jobs that ended in the same state for the same reason are one group with the count, the files and the rules. The
   * reason is the note without the job's own file at its start, so notes that name their file group too. The groups are
   * in the order of their first job, oldest first.
   */
  parkedGroups(keep: (line: LogLine) => boolean = () => true): ParkedGroup[] {
    const groups = new Map<string, ParkedGroup>();
    for (const line of this.named("job.state").filter((found) => NOT_FINISHED.has(this.stateOf(found)) && keep(found))) {
      const { result, data } = line;
      const file = oneLine(data?.["file"]);
      const rule = oneLine(data?.["rule"]);
      const note = oneLine(data?.["note"]);
      const reason = note.startsWith(`${file} `) ? note.slice(file.length + 1) : note;
      const key = `${result}\n${reason}`;
      const park = data?.["park"];
      const group = groups.get(key) ?? { result, state: this.stateOf(line), park: isParkReason(park) ? park : undefined, reason, note, files: [], rules: [], count: 0 };
      if (!group.files.includes(file)) group.files.push(file);
      if (!group.rules.includes(rule)) group.rules.push(rule);
      groups.set(key, { ...group, count: group.count + 1 });
    }
    return [...groups.values()];
  }

  /** A quarantined job, or one parked as critical or for a reason the crew counts as critical, waits for a person. */
  private needsPerson = (line: LogLine): boolean => {
    const state = this.stateOf(line);
    const park = line.data?.["park"];
    if (state === "QUARANTINED") return true;
    return state === "PARKED" && (line.critical === true || park === "model_refused" || (isParkReason(park) && isCriticalPark(park)));
  };

  /** Jobs parked for a person that are not critical jobs: they have a Needs-you line of their own. */
  personParkJobs(): Set<string | null> {
    const critical = new Set(this.criticalJobs().map(({ line }) => line.job_id));
    return new Set(this.named("job.state").flatMap((line) => (this.needsPerson(line) && !critical.has(line.job_id) ? [line.job_id] : [])));
  }

  /** A group's line in plain words. The note is shown only when the log names no park reason to say why. */
  private parkLine({ state, park, note, files, rules, count }: ParkedGroup, v: ValueText): string {
    // The role is read from the crew's own note, which names the Fixer or the Reviewer.
    const role = /^the (Fixer|Reviewer) could not reach the model/u.exec(note)?.[1];
    const end = park === "model_refused" ? `parked because the ${role ?? "crew"} could not reach the model for this job twice in a row` : endWords(state, park);
    const why = park === undefined && note !== "" && note !== "unknown" ? `: ${v(note)}` : "";
    if (count === 1) return `${v(rules[0])} in ${v(files[0])} ${end}${why}`;
    return `${count} jobs in ${plural(files.length, "file")} (${v(shortList(files, 3))}), rules ${v(shortList(sharedPrefix(rules), 5))}, ${end}${why}`;
  }

  /** The issue's severity, from the newest `job.state` line of the job that recorded one. */
  severityOf(job: string | null): string {
    const line = this.named("job.state").findLast(({ job_id: id, data }) => id === job && typeof data?.["severity"] === "string");
    return String(line?.data?.["severity"] ?? "");
  }

  /**
   * Every job whose end sent a critical message, by the notifier's own rule (`criticalJob`): a BLOCKER or CRITICAL issue
   * not fixed, or a critical park reason. A job line the crew marked critical counts too. In time order.
   */
  criticalJobs(): { readonly line: LogLine; readonly found: CriticalJob }[] {
    return [...this.lastStates().values()].flatMap((line) => {
      const state = this.stateOf(line);
      const found = criticalJob(state, line.data?.["park"], this.severityOf(line.job_id), line.data?.["mode"]);
      if (found !== undefined) return [{ line, found }];
      if (line.critical === true && NOT_FINISHED.has(state)) return [{ line, found: { kind: "stopped" as const, severity: "", why: state.toLowerCase(), lead: "A job was stopped" } }];
      return [];
    });
  }

  /**
   * The night's critical items, oldest first: critical jobs grouped by lead and end, then each other critical line that
   * leads the Needs-you list. Each has its Needs-you text and the words the headline uses.
   */
  criticalItems(v: ValueText): { readonly ms: number; readonly text: string; readonly headline: string }[] {
    const groups = new Map<string, { lines: LogLine[]; lead: string; end: string }>();
    for (const { line, found } of this.criticalJobs()) {
      // With no park reason to say why, the crew's note says it.
      const note = oneLine(line.data?.["note"]);
      const why = isParkReason(line.data?.["park"]) || note === "unknown" || note === "" ? "" : `: ${v(note)}`;
      const end = `${endWords(this.stateOf(line), line.data?.["park"])}${why}`;
      const key = `${found.lead}\n${end}`;
      const group = groups.get(key) ?? { lines: [], lead: found.lead, end };
      group.lines.push(line);
      groups.set(key, group);
    }
    const jobs = [...groups.values()].map(({ lines, lead, end }) => {
      const [first] = lines as [LogLine, ...LogLine[]];
      const files = [...new Set(lines.map(({ data }) => oneLine(data?.["file"])))];
      const rules = [...new Set(lines.map(({ data }) => oneLine(data?.["rule"])))];
      const where =
        lines.length === 1
          ? `${v(rules[0])} in ${v(files[0])}`
          : `${lines.length} jobs in ${plural(files.length, "file")} (${v(shortList(files, 3))}), rules ${v(shortList(sharedPrefix(rules), 5))}`;
      const at = `${v(first.data?.["rule"])} in ${v(first.data?.["file"])}`;
      return { ms: Date.parse(first.time), text: `Critical: ${lead}: ${where}, ${end}`, headline: `${lead} for ${at} at ${this.time(first.time)}${lines.length > 1 ? ` (${lines.length} jobs)` : ""}` };
    });
    const lines = this.urgentGroups().map((group) => {
      const [first] = group as [LogLine, ...LogLine[]];
      return { ms: Date.parse(first.time), text: `Critical: ${this.criticalText(group, v)}`, headline: `${this.lineWords(first, v)}${this.aboutWords(first, v)} at ${this.time(first.time)}` };
    });
    return [...jobs, ...lines].map((item, index) => ({ item, index })).sort((a, b) => (a.item.ms || 0) - (b.item.ms || 0) || a.index - b.index).map(({ item }) => item);
  }

  /** Critical items: every critical job, and every critical line that is not a job's end. */
  criticalCount(): number {
    return this.criticalGroups((line) => !(line.event === "job.state" && NOT_FINISHED.has(this.stateOf(line)))).length + this.criticalJobs().length;
  }

  /** A restart can be cut short too, so every continued start is listed, whether or not it got as far as resuming. */
  restarts(): Restart[] {
    const marks = this.events.filter(({ event }) => event === "crew.start" || event === "crew.resumed");
    return marks.flatMap((start, index) => {
      if (start.event !== "crew.start" || start.result !== CONTINUED_RUN) return [];
      const next = marks[index + 1];
      const resumed = next?.event === "crew.resumed" ? next : undefined;
      const { number, of, step, round } = resumed?.data ?? {};
      return [
        {
          time: start.time,
          stoppedAt: start.data?.["stopped_at"],
          crashed: start.data?.["crashed"] === true,
          ...(resumed === undefined ? {} : { resumed: { time: resumed.time, number, of, step, round } }),
        },
      ];
    });
  }

  /** A restart in the event's own form: "03:12 the process stopped. 03:13 picked up again from step 4 of 6." */
  restartText({ time, stoppedAt, crashed, resumed }: Restart, v: ValueText): string {
    if (stoppedAt === undefined) return `${this.clock(time)} the process started again; the log has nothing from before that.`;
    const stopped = `${this.clock(stoppedAt)} the process ${crashed ? "crashed" : "stopped"}.`;
    if (resumed === undefined) return `${stopped} ${this.clock(time)} it started again, but stopped before it could pick up.`;
    return `${stopped} ${this.clock(resumed.time)} picked up again from step ${v(resumed.number)} of ${v(resumed.of)}.`;
  }

  /**
   * Each outage of the model lasts from its `model.unavailable` line to the `model.reachable` line after it, or to the
   * last line of the log when the model never came back.
   */
  outages(): Outage[] {
    const end = this.window()?.endMs;
    const at = (value: unknown, fallback: string): number => {
      const ms = Date.parse(typeof value === "string" ? value : fallback);
      return Number.isNaN(ms) ? Date.parse(fallback) : ms;
    };
    const found: Outage[] = [];
    let open: number | undefined;
    for (const { event, time, data } of this.events) {
      if (event === "model.unavailable" && open === undefined) {
        open = at(data?.["since"], time);
      } else if (event === "model.reachable" && open !== undefined) {
        found.push({ from: open, to: Math.max(open, at(data?.["until"], time)), ended: true });
        open = undefined;
      }
    }
    if (open !== undefined) found.push({ from: open, to: Math.max(open, end ?? open), ended: false });
    return found.filter(({ from, to }) => !Number.isNaN(from) && !Number.isNaN(to));
  }

  /**
   * Each outage of SonarQube or GitHub lasts from its `outage.started` line to the `outage.ended` line of the same
   * service, or to the window's end (else the last line) when the service never answered again.
   */
  serviceOutages(): ServiceOutage[] {
    const end = this.window()?.endMs ?? this.times.at(-1);
    const at = (value: unknown, fallback: string): number => {
      const ms = Date.parse(typeof value === "string" ? value : fallback);
      return Number.isNaN(ms) ? Date.parse(fallback) : ms;
    };
    const found: ServiceOutage[] = [];
    const open = new Map<string, number>();
    for (const { event, time, data } of this.events) {
      const service = oneLine(data?.["service"]);
      if (event === "outage.started" && !open.has(service)) {
        open.set(service, at(data?.["since"], time));
      } else if (event === "outage.ended") {
        const from = open.get(service);
        if (from === undefined) continue;
        found.push({ service, from, to: Math.max(from, at(data?.["until"], time)), ended: true });
        open.delete(service);
      }
    }
    for (const [service, from] of open) found.push({ service, from, to: Math.max(from, end ?? from), ended: false });
    return found.filter(({ from, to }) => !Number.isNaN(from) && !Number.isNaN(to)).sort((a, b) => a.from - b.from);
  }

  /** "SonarQube did not answer for 6 min, from 12:04 to 12:10 (UTC); the crew waited and carried on." */
  serviceOutageText({ service, from, to, ended }: ServiceOutage): string {
    if (ended) return `${service} did not answer for ${duration(to - from)}, from ${utcClock(from)} to ${utcClock(to)} (UTC); the crew waited and carried on.`;
    return `${service} did not answer from ${utcClock(from)} to the end at ${utcClock(to)} (UTC), ${duration(to - from)}; the crew waited, and the night ended at the window.`;
  }

  /** "SonarQube did not answer for 6 minutes; the crew waited and carried on", for the longest outage, or undefined. */
  serviceOutageWords(): string | undefined {
    const outages = this.serviceOutages();
    const longest = outages.reduce<ServiceOutage | undefined>((best, outage) => (best === undefined || outage.to - outage.from > best.to - best.from ? outage : best), undefined);
    if (longest === undefined) return undefined;
    const minutes = Math.max(1, Math.round((longest.to - longest.from) / 60_000));
    const more = outages.length > 1 ? ` (${plural(outages.length - 1, "more outage")} of SonarQube or GitHub)` : "";
    const after = outages.every(({ ended }) => ended) ? "the crew waited and carried on" : "the crew waited, and the night ended at the window";
    return `${longest.service} did not answer for ${plural(minutes, "minute")}${more}; ${after}`;
  }

  /** Waits last until their `until` or the next line that is not `crew.alive`, whichever is first. */
  waitSpans(): WaitSpan[] {
    const end = this.times.at(-1);
    if (end === undefined || this.times.length < 2) return [];
    const waitEnds: (number | undefined)[] = [];
    let following: number | undefined;
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      waitEnds[index] = following ?? (index < this.events.length - 1 ? end : undefined);
      if (this.events[index]?.event !== ALIVE) following = this.times[index];
    }
    return this.events.flatMap(({ event, data }, index) => {
      const kind = WAIT_KINDS[event];
      const at = this.times[index];
      const next = waitEnds[index];
      if (kind === undefined || at === undefined || next === undefined || Number.isNaN(at)) return [];
      const until = Date.parse(String(data?.["until"]));
      return [{ kind, from: at, to: Math.max(at, Number.isNaN(until) ? next : Math.min(until, next)) }];
    });
  }

  /** Merges, one entry per merged job, with every fact the log recorded and links only from checked values. */
  changes(): ReportChange[] {
    const behaviours = this.behaviours();
    const project = this.links.sonarProject;
    return this.merged().map(({ time, data, job_id: job }) => {
      const rule = oneLine(data?.["rule"]);
      const pr = prNumberOf(data?.["pr"]);
      const prUrl = pullRequestUrl(this.links, pr);
      const mergeStep = job === null ? undefined : this.stepData(job, "merge").at(-1);
      const sha = mergeStep?.["merged_sha"];
      const commit = shortShaOf(sha);
      const shaUrl = commitUrl(this.links, sha);
      const issue = typeof data?.["issue"] === "string" ? oneLine(data["issue"]) : undefined;
      const issueLink = issueUrl(project, data?.["issue"]);
      const page = rulePageUrl(data?.["rule"]);
      const line = this.lineOf(job);
      const began = job === null ? undefined : this.stepData(job, "begin_attempt").at(-1);
      const number = began?.["candidate"];
      const before = typeof number === "number" && job !== null ? this.stepData(job, "decide").findLast((step) => step["candidate"] === number - 1) : undefined;
      const failed = before?.["candidate_failed"];
      const failedSha = before?.["candidate_sha"];
      const note = this.behaviourNote(job);
      return {
        jobId: job,
        prText: oneLine(data?.["pr"]),
        ...(pr === undefined ? {} : { pr }),
        ...(prUrl === undefined ? {} : { prUrl }),
        ...(commit === undefined ? {} : { commit }),
        ...(shaUrl === undefined ? {} : { commitUrl: shaUrl }),
        rule,
        ruleWords: ruleWords(rule),
        file: oneLine(data?.["file"]),
        ...(line === undefined ? {} : { line }),
        ...(issue === undefined ? {} : { issue }),
        ...(issueLink === undefined ? {} : { issueUrl: issueLink }),
        ...(page === undefined ? {} : { rulePageUrl: page }),
        mergedAt: time,
        ...(typeof number === "number" ? { candidate: { number, of: oneLine(began?.["candidates"]) } } : {}),
        ...(failed === undefined || failed === null ? {} : { candidateFailed: oneLine(failed) }),
        ...(typeof failedSha === "string" ? { candidateFailedSha: failedSha } : {}),
        updated: mergeStep?.["updated"] === true,
        behaviour: behaviourWords(job === null ? undefined : behaviours.get(job)),
        ...(note === undefined ? {} : { behaviourNote: note }),
      };
    });
  }

  /** The links of one change for a Done line: the pull request, the commit and the issue. */
  static changeLinks(change: ReportChange): ReportLink[] {
    return [
      ...(change.prUrl === undefined || change.pr === undefined ? [] : [{ label: `pull request ${change.pr}`, url: change.prUrl }]),
      ...(change.commitUrl === undefined || change.commit === undefined ? [] : [{ label: `commit ${change.commit}`, url: change.commitUrl }]),
      ...(change.issueUrl === undefined ? [] : [{ label: "issue", url: change.issueUrl }]),
    ];
  }

  /** The Done line of a change, without its links. Only the crew's words carry no `v`. */
  doneText(change: ReportChange, v: ValueText): string {
    const words = change.ruleWords === change.rule ? "" : `${capital(change.ruleWords)}: `;
    const where = `${words}${v(change.rule)} in ${v(change.file)}, merged in pull request ${v(change.prText)} at ${this.time(change.mergedAt)}`;
    const facts = [
      ...(change.candidate === undefined ? [] : [`candidate ${change.candidate.number} of ${v(change.candidate.of)}`]),
      ...(change.candidate === undefined || change.candidateFailed === undefined
        ? []
        : [`candidate ${change.candidate.number - 1} failed because ${v(change.candidateFailed)}`]),
      ...(change.updated ? ["updated to the latest main and retested"] : []),
    ];
    const red = NightStory.redThenGreen(change, v);
    return `${where}; behaviour check: ${change.behaviour}${facts.map((fact) => `; ${fact}`).join("")}${red === undefined ? "" : `. ${red}`}`;
  }

  /**
   * "Attempt 1 (commit abc1234) failed the SonarQube gate; attempt 2 fixed it." for a merge whose earlier attempt failed
   * a check, from the crew's own `decide` line. The log is masked when written, so nothing is masked again here.
   */
  static redThenGreen(change: ReportChange, v: ValueText): string | undefined {
    if (change.candidate === undefined || change.candidateFailed === undefined) return undefined;
    const earlier = { number: change.candidate.number - 1, status: "failed", detail: change.candidateFailed, ...(change.candidateFailedSha === undefined ? {} : { sha: change.candidateFailedSha }) };
    return redThenGreenLine(earlier, change.candidate.number, (text) => text, v);
  }

  /** The last behaviour verdict of each job, counted by verdict. An unknown verdict counts as not run. */
  behaviourTally(): Record<BehaviourVerdict, number> {
    const tally: Record<BehaviourVerdict, number> = { held: 0, broken: 0, not_covered: 0, not_run: 0 };
    for (const found of this.behaviours().values()) {
      const verdict = BEHAVIOUR_VERDICTS.find((one) => one === found) ?? "not_run";
      tally[verdict] += 1;
    }
    return tally;
  }

  /** The behaviour verdicts of the night, counted. */
  behaviourCounts(): string {
    const tally = this.behaviourTally();
    return `Behaviour check: ${BEHAVIOUR_VERDICTS.map((verdict) => `${tally[verdict]} ${behaviourWords(verdict)}`).join(", ")}.`;
  }

  /** The last `crew.stop` line. */
  stop(): LogLine | undefined {
    return this.named("crew.stop").at(-1);
  }

  /** Every round reads a count before its jobs. The night's "before" is the one of round 1, its "after" the last. */
  openCount(when: "before" | "after"): number | undefined {
    const lines = this.named("sonar.count").filter(({ data }) => data?.["when"] === when);
    const first = lines.find(({ data }) => (data?.["round"] ?? 1) === 1);
    const open = (when === "before" ? first : lines.at(-1))?.data?.["open"];
    return typeof open === "number" ? open : undefined;
  }

  /** The first time each limit was used up, as "all 2 Fixer runs at 00:04 UTC". */
  usedUp(v: ValueText): string[] {
    const seen = new Map<string, LogLine>();
    for (const line of this.named("limit.reached")) {
      const limit = String(line.data?.["limit"]);
      if (!seen.has(limit)) seen.set(limit, line);
    }
    return [...seen].map(([limit, { data }]) => {
      const name = v(LIMIT_NAMES[limit] ?? limit);
      const heldBy = data?.["held_by"];
      if (heldBy !== undefined) return `${name} at ${this.time(data?.["at"])} (${v(heldBy)})`;
      return `all ${v(data?.["max"])} ${name} at ${this.time(data?.["at"])}`;
    });
  }

  /** Held jobs grouped by why they are held, with the numbers of their pull requests. */
  heldGroups(): { readonly reason: string; readonly kind: unknown; readonly prs: unknown[]; readonly lines: LogLine[] }[] {
    const groups = new Map<string, { reason: string; kind: unknown; prs: unknown[]; lines: LogLine[] }>();
    for (const line of this.named("job.state").filter((found) => this.stateOf(found) === HELD)) {
      const { data } = line;
      const bySwitch = data?.["held"] === "switch";
      const key = bySwitch ? "switch" : `policy\n${oneLine(data?.["kind"])}`;
      const group = groups.get(key) ?? { reason: bySwitch ? "switch" : "policy", kind: data?.["kind"], prs: [], lines: [] };
      const pr = data?.["pr"];
      if (pr !== undefined && pr !== null) group.prs.push(pr);
      group.lines.push(line);
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  heldText({ reason, kind, prs }: Pick<ReturnType<NightStory["heldGroups"]>[number], "reason" | "kind" | "prs">, v: ValueText): string {
    const why = reason === "switch" ? "merges were switched off (state/HOLD_MERGES)" : `by policy, ${v(kind)} changes are pr-only`;
    return `${why}: pull ${prs.length === 1 ? "request" : "requests"} ${prs.length === 0 ? NOT_RECORDED : prs.map((pr) => v(pr)).join(", ")}`;
  }

  /** Jobs the merge switch held. */
  mergesHeld(): number {
    const held = this.named("job.state").filter(({ data }) => data?.["state"] === HELD && data["held"] === "switch");
    return new Set(held.map(({ job_id: job }) => job)).size;
  }

  /**
   * Main's gate as last read, when that reading holds merges: not OK, or not read in time after a merge. A hold the crew
   * lifted later by itself (`merges.released_by_crew`) holds nothing any more.
   */
  redMainGate(): LogLine | undefined {
    const last = this.named("gate.main").at(-1);
    if (last === undefined) return undefined;
    const red = last.data?.["when"] === "after_merge" ? last.result !== "ok" : last.result === "not_ok";
    if (!red) return undefined;
    const released = this.events.slice(this.events.indexOf(last) + 1).some(({ event }) => event === "merges.released_by_crew");
    return released ? undefined : last;
  }

  /** The words of a held main gate: "could not be read after pull request N (reason)" or "is ERROR at abc1234 ...". */
  mainGateHoldWords({ result, data }: LogLine, v: ValueText): { readonly unread: boolean; readonly words: string; readonly fix: string } {
    const pr = prNumberOf(data?.["pr"]);
    const after = pr === undefined ? "" : ` after pull request ${pr}`;
    if (data?.["when"] === "after_merge" && result === "unavailable") {
      const problems = oneLine(data["problems"]);
      const reason = problems === "" ? oneLine(data["status"]) : (problems.split("; ")[0] ?? problems);
      return { unread: true, words: `could not be read${after} (${v(reason)})`, fix: MAIN_UNREAD_FIX };
    }
    const sha = shortShaOf(data?.["sha"]) ?? "an unrecorded commit";
    return { unread: false, words: `is ${v(data?.["status"])} at ${sha}${after}`, fix: MAIN_RED_FIX };
  }

  /** Critical lines that lead the Needs-you list: parks are listed by reason, outages and main's gate on their own. */
  urgentGroups(): LogLine[][] {
    return this.criticalGroups(
      (line) => !(line.event === "job.state" && NOT_FINISHED.has(this.stateOf(line))) && !OWN_ITEMS.has(line.event) && !this.movedAfterStall(line),
    );
  }

  /** A stalled job that moved again later (a new state or a finished step) needs no one: the stall is over. */
  private movedAfterStall(line: LogLine): boolean {
    if (line.event !== "job.stalled" || line.job_id === null) return false;
    return this.events.slice(this.events.indexOf(line) + 1).some(({ job_id: job, event }) => job === line.job_id && (event === "job.state" || event === "step.done"));
  }

  /**
   * Everything that needs a person tonight, most urgent first, each with its kind: every item the notifier sends as
   * critical (critical lines, critical jobs by `criticalJob`, a stall that did not move again), held pull requests,
   * parks that need a person (critical parks by `isCriticalPark`, quarantines, `model_refused`), outages that did not
   * end and a red main gate. The one source for "does anything need you": the Needs-you list, the headline's closing
   * words and the flags of Decide this morning all read it.
   */
  needs(v: ValueText): NeedItem[] {
    const critical = this.criticalItems(v).map(({ text }): NeedItem => ({ kind: "critical", text }));
    const held = this.heldGroups().map(
      (group): NeedItem => ({
        kind: "held",
        text: `Held for a person, ${this.heldText(group, v)}`,
        links: group.prs.flatMap((pr) => {
          const url = pullRequestUrl(this.links, pr);
          return url === undefined ? [] : [{ label: `pull request ${prNumberOf(pr) ?? ""}`, url }];
        }),
        lines: group.lines,
      }),
    );
    const person = this.personParkJobs();
    const parked = this.parkedGroups((line) => this.needsPerson(line) && person.has(line.job_id)).map((group): NeedItem => ({ kind: "park", text: `Needs a person: ${this.parkLine(group, v)}` }));
    const outages = this.outages()
      .filter(({ ended }) => !ended)
      .map((outage): NeedItem => ({ kind: "outage", text: this.openOutageText(outage, v), outage }));
    const gate = this.redMainGate();
    const red = gate === undefined ? [] : [{ kind: "main_gate" as const, ...this.redGateItem(gate, v), lines: [gate] }];
    return [...critical, ...held, ...parked, ...outages, ...red];
  }

  /** The Needs-you list as report lines. */
  needsYou(v: ValueText): ReportItem[] {
    return this.needs(v).map(({ text, links }) => (links === undefined ? { text } : { text, links }));
  }

  /** An outage that did not end: the model could not be reached for the job it was found on, in plain words. */
  private openOutageText({ from }: Outage, v: ValueText): string {
    const line = this.named("model.unavailable").find(({ time, data }) => Date.parse(typeof data?.["since"] === "string" ? data["since"] : time) === from);
    const about = line === undefined ? "" : this.aboutWords(line, v);
    return `The model could not be reached${about} at ${utcClock(from)} UTC, and the log shows no recovery since: check the crew's Claude sign-in.`;
  }

  private redGateItem(line: LogLine, v: ValueText): ReportItem {
    const pr = prNumberOf(line.data?.["pr"]);
    const url = pullRequestUrl(this.links, pr);
    const { words, fix } = this.mainGateHoldWords(line, v);
    return {
      text: `Main's SonarQube gate ${words}, so merges are held: ${fix}.`,
      ...(url === undefined || pr === undefined ? {} : { links: [{ label: `pull request ${pr}`, url }] }),
    };
  }

  /** Each decided candidate that failed, in log order. */
  private failures(): { readonly job: string | null; readonly candidate: unknown; readonly reason: string; readonly ms: number }[] {
    return this.named("step.done").flatMap(({ job_id: job, data, time }) => {
      const failed = data?.["candidate_failed"];
      if (data?.["step"] !== "decide" || typeof failed !== "string" || failed.trim() === "") return [];
      return [{ job, candidate: data["candidate"], reason: oneLine(failed), ms: Date.parse(time) }];
    });
  }

  /**
   * One line per job: "Candidates 1 and 2 for an unused local variable in a.py failed: the Fixer ended with exit code 1".
   * When the candidates failed for different reasons, each is named with its reason.
   */
  failedCandidates(v: ValueText): string[] {
    const byJob = new Map<string | null, { candidate: unknown; reason: string }[]>();
    for (const { job, candidate, reason } of this.failures()) byJob.set(job, [...(byJob.get(job) ?? []), { candidate, reason }]);
    return [...byJob].map(([job, failed]) => {
      const { rule, file } = this.where(job);
      const numbers = failed.map(({ candidate }) => v(candidate));
      const which = failed.length === 1 ? `Candidate ${numbers[0]}` : `Candidates ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
      const reasons = new Set(failed.map(({ reason }) => reason));
      const why = reasons.size === 1 ? v(failed[0]?.reason) : failed.map(({ candidate, reason }) => `candidate ${v(candidate)}, ${v(reason)}`).join("; ");
      return `${which} for ${v(ruleWords(rule))} in ${v(file)} failed: ${why}.`;
    });
  }

  /**
   * Three or more failed candidates in a row with the same reason within 30 minutes are one line, in fixed words. An
   * exit code is named; any other reason is not repeated here, as the lines above name it.
   */
  failureStreaks(): string[] {
    return this.streaks().map(({ text }) => text);
  }

  /** Streaks that name an exit code: the Fixer could not run, most often because the model sign-in was lost. */
  signInStreaks(): FailureStreak[] {
    return this.streaks().filter(({ code }) => code !== undefined);
  }

  /** The sign-in streaks in a few words, such as "8 candidates ended with exit code 1 in 2 streaks", or undefined. */
  signInStreakWords(): string | undefined {
    const streaks = this.signInStreaks();
    if (streaks.length === 0) return undefined;
    const total = streaks.reduce((sum, { count }) => sum + count, 0);
    const codes = [...new Set(streaks.map(({ code }) => code))].join(" or ");
    return streaks.length === 1 ? `${total} candidates in a row ended with exit code ${codes}` : `${total} candidates ended with exit code ${codes} in ${streaks.length} streaks`;
  }

  private streaks(): FailureStreak[] {
    const failures = this.failures().filter(({ ms }) => !Number.isNaN(ms));
    const streaks: FailureStreak[] = [];
    let index = 0;
    while (index < failures.length) {
      const first = failures[index] as (typeof failures)[number];
      let end = index;
      while (end + 1 < failures.length && failures[end + 1]?.reason === first.reason && (failures[end + 1]?.ms ?? 0) - first.ms <= STREAK_MS) end += 1;
      const count = end - index + 1;
      if (count >= STREAK_MIN) {
        const last = failures[end] as (typeof failures)[number];
        const code = /exit code (\d{1,3})\b/u.exec(first.reason)?.[1];
        const what = code === undefined ? "failed for the same reason" : `ended with exit code ${code}`;
        const hint = code === undefined ? "worth a look by a person" : "check the model sign-in";
        const from = new Date(first.ms).toISOString();
        const to = new Date(last.ms).toISOString();
        streaks.push({
          count,
          ...(code === undefined ? {} : { code }),
          from: first.ms,
          to: last.ms,
          text: `${count} candidates in a row ${what} between ${this.clock(from)} and ${this.time(to)}: ${hint}.`,
        });
      }
      index = end + 1;
    }
    return streaks;
  }

  outageText({ from, to, ended }: Outage): string {
    const end = ended ? utcClock(to) : `the end of the log at ${utcClock(to)}, with no recovery`;
    return `The model was unreachable for ${duration(to - from)}, from ${utcClock(from)} to ${end} (UTC).`;
  }

  /** In plain words: parks, failed candidates, outages, restarts, log repairs, limits that ended work early. */
  wentWrong(v: ValueText): string[] {
    const stop = this.stop();
    const early = stop === undefined || stop.result === "window_closed" ? [] : [`The night ended early: ${v(stop.result)} at ${this.time(stop.time)}.`];
    const critical = this.criticalGroups(
      (line) => !(line.event === "job.state" && NOT_FINISHED.has(this.stateOf(line))) && !line.event.startsWith("model.") && line.event !== "crew.stop",
    ).map((group) => `Critical: ${this.criticalText(group, v)}`);
    // Only jobs that failed: a skip by policy or a superseded job was left alone on purpose (see `alsoHappened`).
    const parks = this.parkedGroups((line) => FAILED_ENDS.has(this.stateOf(line))).map((group) => this.parkLine(group, v));
    const repairs = this.named("log.repaired").map(({ time, result }) => `${this.time(time)} the log was repaired: ${v(result)}.`);
    const limits = this.usedUp(v).map((limit) => `A limit ended work early: ${limit}.`);
    return [
      ...early,
      ...critical,
      ...parks,
      ...this.failureStreaks(),
      ...this.failedCandidates(v),
      ...this.outages().map((outage) => this.outageText(outage)),
      ...this.serviceOutages().map((outage) => this.serviceOutageText(outage)),
      ...this.restarts().map((restart) => this.restartText(restart, v)),
      ...repairs,
      ...limits,
    ];
  }

  /** True when every merged job has a green reading of main's gate after its merge. */
  private greenAfterEveryMerge(): boolean {
    const merged = new Set(this.merged().map(({ job_id: job }) => job));
    if (merged.size === 0 || merged.has(null)) return false;
    const green = new Set(
      this.named("gate.main")
        .filter(({ data, result }) => data?.["when"] === "after_merge" && result === "ok")
        .map(({ job_id: job }) => job),
    );
    return [...merged].every((job) => green.has(job));
  }

  /**
   * Jobs left alone on purpose, one line per kind with its count. Never a failure. BLOCKER and CRITICAL issues the
   * team's own table skipped have a line of their own, first, and are not counted again in the skipped line.
   */
  alsoHappened(v: ValueText): string[] {
    const ends = [...this.lastStates().values()];
    const policy = new Set(ends.filter((line) => isPolicySkippedCritical(this.stateOf(line), line.data?.["mode"], this.severityOf(line.job_id))));
    const lineOf = (state: string, words: string): string[] => {
      const found = ends.filter((line) => this.stateOf(line) === state && !policy.has(line) && !isCoveredEnd(line));
      if (found.length === 0) return [];
      const rules = [...new Set(found.map(({ data }) => oneLine(data?.["rule"])))];
      const files = [...new Set(found.map(({ data }) => oneLine(data?.["file"])))];
      return [`Left alone on purpose: ${plural(found.length, "job")} ${words}, in ${plural(files.length, "file")} (${v(shortList(files, 3))}), rules ${v(shortList(sharedPrefix(rules), 5))}.`];
    };
    return [
      ...this.policySkipLine([...policy], v),
      ...lineOf("SKIPPED", "skipped by policy or over the limits"),
      ...lineOf("SUPERSEDED", "superseded by newer work on the same issue"),
      ...this.alreadyHadLine(v),
    ];
  }

  /**
   * The issues the scout found again while an earlier pull request still covered them (`scout.known`), and those of
   * jobs superseded for it before their push or pull request. Neither parked nor failed: no second pull request opened.
   */
  alreadyHadPullRequest(): { readonly issues: readonly string[]; readonly jobs: number; readonly pullRequests: readonly number[] } {
    const covered = [...this.lastStates().values()].filter(isCoveredEnd);
    const known = this.named("scout.known");
    const issues = new Set([...known, ...covered].map(({ data }) => oneLine(data?.["issue"])));
    const supersededSteps = this.named("step.done").filter(({ data }) => typeof data?.["covered_by"] === "string");
    const numbers = [...known, ...supersededSteps].map(({ data }) => data?.["pr"]);
    const pullRequests = [...new Set(numbers.filter((pr): pr is number => Number.isInteger(pr)))].sort((a, b) => a - b);
    return { issues: [...issues].sort((a, b) => (a < b ? -1 : Number(a > b))), jobs: covered.length, pullRequests };
  }

  /** "Already had a pull request: 1 issue (AZ-1), pull request 25.", or nothing when there is none. */
  private alreadyHadLine(v: ValueText): string[] {
    const { issues, pullRequests } = this.alreadyHadPullRequest();
    if (issues.length === 0) return [];
    const prs = pullRequests.length === 0 ? "" : `, ${pullRequests.length === 1 ? "pull request" : "pull requests"} ${v(shortList(pullRequests.map(String), 5))}`;
    return [`Already had a pull request: ${plural(issues.length, "issue")} (${v(shortList(issues, 3))}) found again while an earlier pull request still covers it${prs}; no second one was opened.`];
  }

  /** "12 critical issues skipped by our rule table (python:S1192 in arrow/locales.py)", or nothing when there are none. */
  private policySkipLine(found: readonly LogLine[], v: ValueText): string[] {
    if (found.length === 0) return [];
    const byRule = new Map<string, string[]>();
    for (const { data } of found) {
      const rule = oneLine(data?.["rule"]);
      const files = byRule.get(rule) ?? [];
      const file = oneLine(data?.["file"]);
      if (!files.includes(file)) files.push(file);
      byRule.set(rule, files);
    }
    const where = [...byRule].map(([rule, files]) => `${v(rule)} in ${files.length === 1 ? v(files[0]) : plural(files.length, "file")}`);
    return [`Left alone on purpose: ${plural(found.length, "critical issue")} skipped by our rule table (${shortList(where, 3)}).`];
  }

  wentWell(): string[] {
    const { fixed, prs } = this.counts();
    const before = this.openCount("before");
    const after = this.openCount("after");
    const removed = before !== undefined && after !== undefined && before > after ? before - after : undefined;
    return [
      ...(fixed > 0 ? [`${plural(fixed, "fix", "fixes")} merged in ${plural(prs, "pull request")}.`] : []),
      ...(removed === undefined ? [] : [`${plural(removed, "SonarQube issue")} fewer: ${before} open before, ${after} after.`]),
      ...(this.greenAfterEveryMerge() ? [`Main's SonarQube gate read green after every merge (${fixed} of ${fixed}).`] : []),
    ];
  }

  private stepLines(step: string): LogLine[] {
    return this.named("step.done").filter(({ data }) => data?.["step"] === step);
  }

  /** The `step` lines of one step that did its work: a skipped or returned step is never counted. */
  ranSteps(step: string): LogLine[] {
    return this.stepLines(step).filter(stepRan);
  }

  /** Jobs the crew accepted for merge: their last state is merged or held for a person. */
  accepted(): number {
    return [...this.lastStates().values()].filter((line) => ["MERGED", HELD].includes(this.stateOf(line))).length;
  }

  /** How the Planner ranked the night's rounds, from its `planner.rank` lines. Only codes and the crew's words are read. */
  private plannerTally(): CrewTally["planner"] {
    const lines = this.named("planner.rank");
    if (lines.length === 0) return undefined;
    const models = lines.filter(({ result }) => result === "model");
    const picksOf = (line: LogLine): string[] => String(line.data?.["picked"] ?? "").split(",").filter((key) => key !== "");
    const ranked = models.reduce((sum, line) => sum + picksOf(line).length, 0);
    const [firstLine] = models;
    const firstKey = firstLine === undefined ? undefined : picksOf(firstLine)[0];
    const firstReason = firstLine === undefined ? undefined : String(firstLine.data?.["reasons"] ?? "").split(",")[0];
    const first = firstKey === undefined ? undefined : { ...this.where(firstKey), reason: isPickReason(firstReason) ? firstReason : ("other" as const) };
    const nothing = (line: LogLine): boolean => line.data?.["reason"] === NOTHING_TO_RANK;
    const rules = lines.filter((line) => line.result === "rules_only");
    const told = rules.filter((line) => !nothing(line));
    const shown = told.at(-1) ?? rules.at(-1);
    const rulesOnly = models.length > 0 ? told : rules;
    return {
      ranked,
      ...(first === undefined ? {} : { first }),
      ...(rulesOnly.length > 0 && shown !== undefined ? { rulesOnly: { rounds: rulesOnly.length, reason: oneLine(shown.data?.["reason"]) } } : {}),
    };
  }

  /** What each role did, from what the log recorded. A role with nothing in the log is left out. */
  crewTally(): CrewTally {
    const planner = this.plannerTally();
    const open = this.openCount("before");
    const plans = this.stepLines("plan");
    const picked = plans.reduce((sum, { data }) => sum + (typeof data?.["planned"] === "number" ? data["planned"] : 0), 0);
    // Only steps that ran count: a step skipped after an earlier failure did no work.
    const fixes = this.ranSteps("fix").length;
    const reviews = this.ranSteps("review");
    const refused = reviews.filter((line) => stepResultOf(line) === "failed").length;
    // Only a verdict other than not_run means a behaviour check ran. A break step without one claims nothing.
    const breaks = this.ranSteps("break");
    const ran = breaks.filter(({ data }) => typeof data?.["behaviour"] === "string" && data["behaviour"] !== "not_run").length;
    const broken = breaks.filter(({ data }) => data?.["behaviour"] === "broken").length;
    const commits = new Set(this.ranSteps("gate").flatMap(({ data }) => (typeof data?.["sha"] === "string" ? [data["sha"]] : [])));
    const { prs, held } = this.counts();
    const down = this.named("crew.down").length;
    return {
      ...(open !== undefined || plans.length > 0 ? { scout: { ...(open === undefined ? {} : { open }), ...(plans.length > 0 ? { picked } : {}) } } : {}),
      ...(planner === undefined ? {} : { planner }),
      ...(fixes > 0 ? { fixer: { attempts: fixes, passed: this.accepted() } } : {}),
      ...(reviews.length > 0 ? { reviewer: { reviewed: reviews.length, refused } } : {}),
      ...(breaks.length > 0 ? { breaker: { ran, steps: breaks.length, broken } } : {}),
      ...(commits.size > 0 ? { verifier: { commits: commits.size } } : {}),
      ...(prs > 0 || held > 0 ? { supervisor: { merged: prs, held } } : {}),
      ...(down > 0 || this.named(ALIVE).length > 0 ? { watchdog: { down } } : {}),
    };
  }

  /** One short fixed line per role, worded from `crewTally`. A role with nothing in the log gets no line. */
  signOffs(): string[] {
    const { scout, planner, fixer, reviewer, breaker, verifier, supervisor, watchdog } = this.crewTally();
    const lines: string[] = [];
    if (scout !== undefined) {
      const read = scout.open === undefined ? "read the open issues (their count was not recorded)" : `read ${plural(scout.open, "open issue")}`;
      lines.push(`Scout: ${read}${scout.picked === undefined ? "" : `, picked ${scout.picked}`}.`);
    }
    if (planner !== undefined) lines.push(plannerSignOff(planner));
    if (fixer !== undefined) lines.push(`Fixer (Tirion): ${plural(fixer.attempts, "attempt")}, ${plural(fixer.passed, "candidate")} passed every check.`);
    if (reviewer !== undefined) {
      const { refused } = reviewer;
      const verdict = refused === 0 ? "refused none" : `refused ${plural(refused, "fix", "fixes")} and stands by ${refused === 1 ? "it" : "all of them"}`;
      lines.push(`Reviewer (Tirion, read-only): reviewed ${plural(reviewer.reviewed, "candidate")}, ${verdict}.`);
    }
    if (breaker !== undefined && breaker.ran > 0) {
      const broken = breaker.broken ?? 0;
      const broke = broken === 0 ? "" : `; ${broken} broke a base test that passed before, and failed`;
      lines.push(`Breaker: ran the base's tests against the change for ${plural(breaker.ran, "candidate")}${broke}.`);
    }
    else if (breaker !== undefined) lines.push(`Breaker: no behaviour check ran for ${plural(breaker.steps, "candidate")}, and the report claims none.`);
    if (verifier !== undefined) lines.push(`Verifier: read the SonarQube gate on ${plural(verifier.commits, "exact commit")}.`);
    if (supervisor !== undefined) lines.push(`Supervisor: merged ${plural(supervisor.merged, "pull request")}${supervisor.held > 0 ? `, held ${supervisor.held} for a person` : ""}.`);
    if (watchdog !== undefined && watchdog.down > 0) lines.push(`Watchdog: found the crew down ${watchdog.down === 1 ? "once" : `${watchdog.down} times`} and wrote it in the log.`);
    else if (watchdog !== undefined) lines.push("Watchdog: nothing to report, which is the point.");
    return lines;
  }

  /** The attempts the model could not answer: each `fix` or `review` step that returned its job for that reason. */
  outageAttempts(): number {
    return this.named("step.done").filter(({ result }) => /^(fix|review): returned\b/u.test(result)).length;
  }

  /** "The model was unavailable for 3 attempts; the crew waited and carried on", from the counts, or undefined. */
  outageWords(): string | undefined {
    const attempts = this.outageAttempts();
    const outages = this.outages();
    if (attempts === 0 || outages.length === 0) return undefined;
    const after = outages.every(({ ended }) => ended) ? "the crew waited and carried on" : "the crew waited, and the model was still unavailable at the end";
    return `The model was unavailable for ${plural(attempts, "attempt")}; ${after}`;
  }

  /** Check steps that failed tonight, a red attempt that a later one fixed included. */
  failedChecks(): number {
    return this.named("step.done").filter(({ data, result }) => CHECK_STEPS.has(String(data?.["step"])) && /: failed\b/u.test(result)).length;
  }

  /**
   * One short sentence on what needs a look when no item needs a person urgently, or undefined when nothing does: a stop
   * before the window closed, a model outage, a pull request held for a person, or a failed check. The calm words are
   * never written beside any of these.
   */
  needsALook(v: ValueText): string | undefined {
    const stop = this.stop();
    if (stop !== undefined && stop.result !== "window_closed") return `Worth a look: the night stopped with ${v(stop.result)}.`;
    if (stop === undefined && this.window() !== undefined) return "Worth a look: the log ends with no recorded stop.";
    if (this.outages().length > 0) {
      const attempts = this.outageAttempts();
      return attempts === 0 ? "Worth a look: the model was unavailable for part of the night." : `Worth a look: the model was unavailable for ${plural(attempts, "attempt")}.`;
    }
    const { held } = this.counts();
    if (held > 0) return `Worth a look: ${plural(held, "pull request")} ${held === 1 ? "is" : "are"} held for a person.`;
    const failed = this.failedChecks();
    if (failed > 0) return `Worth a look: ${plural(failed, "check")} failed tonight.`;
    return undefined;
  }

  /** When nothing went wrong: the one event nearest to going wrong. A Reviewer refusal first, then the longest gate wait. */
  closestCall(v: ValueText): string | undefined {
    const refusal = this.stepLines("review").find(({ result }) => result.startsWith("review: failed"));
    if (refusal !== undefined) {
      const { rule, file } = this.where(refusal.job_id);
      return `Closest call: at ${this.time(refusal.time)} the Reviewer refused a candidate for ${v(rule)} in ${v(file)}.`;
    }
    const waits = this.named("step.done").filter(({ data }) => typeof data?.["gate_wait_ms"] === "number" && data["gate_wait_ms"] > 0);
    const longest = waits.reduce<LogLine | undefined>((best, line) => (best === undefined || Number(line.data?.["gate_wait_ms"]) > Number(best.data?.["gate_wait_ms"]) ? line : best), undefined);
    if (longest === undefined) return undefined;
    const { rule, file } = this.where(longest.job_id);
    return `Closest call: the longest wait for SonarQube's gate, ${duration(Number(longest.data?.["gate_wait_ms"]))} for ${v(rule)} in ${v(file)}.`;
  }

  /** Suggestions from fixed rules. */
  followUps(v: ValueText): string[] {
    const parks = new Map<string, { rule: string; file: string; jobs: Set<string | null>; times: number }>();
    for (const line of this.named("job.state").filter((found) => ["PARKED", "QUARANTINED"].includes(this.stateOf(found)))) {
      const rule = oneLine(line.data?.["rule"]);
      const file = oneLine(line.data?.["file"]);
      const key = `${rule}\n${file}`;
      const found = parks.get(key) ?? { rule, file, jobs: new Set(), times: 0 };
      found.jobs.add(line.job_id);
      found.times += 1;
      parks.set(key, found);
    }
    const repeated = [...parks.values()]
      .filter(({ times }) => times >= 2)
      .map(({ rule, file, jobs, times }) => {
        const parked = times === 2 ? "twice" : `${times} times`;
        return `${plural(jobs.size, "issue")} of ${v(rule)} in ${v(file)} ${jobs.size === 1 ? "was" : "were"} parked ${parked}: worth a look by a person`;
      });
    const outage = this.outages().reduce((sum, { from, to }) => sum + (to - from), 0);
    const { held } = this.counts();
    const crashes = this.restarts().filter(({ crashed }) => crashed).length;
    return [
      ...repeated,
      ...(outage > 0 ? [`the model was unreachable for ${duration(outage)}: check the sign-in`] : []),
      ...this.heldGateFollowUp(),
      ...(held > 0 ? [`${plural(held, "pull request")} ${held === 1 ? "waits" : "wait"} for a decision by a person`] : []),
      ...this.usedUp(v).map((limit) => `a limit ended work early (${limit}): worth checking that it fits the backlog`),
      ...(crashes > 0 ? [`the process crashed ${crashes === 1 ? "once" : `${crashes} times`}: the incident files in runs/ say why`] : []),
    ];
  }

  private heldGateFollowUp(): string[] {
    const gate = this.redMainGate();
    if (gate === undefined) return [];
    const { unread, fix } = this.mainGateHoldWords(gate, oneLine);
    return [unread ? `main's gate could not be read, so merges are still held: ${fix}` : `main's gate is red: ${fix}`];
  }

  /** Points for the dashboard, in time order. */
  timeline(): TimelinePoint[] {
    const points: TimelinePoint[] = [];
    const add = (time: string, point: Omit<TimelinePoint, "ms">): void => {
      const ms = Date.parse(time);
      if (!Number.isNaN(ms)) points.push({ ms, ...point });
    };
    const start = this.named("crew.start").find(({ result }) => result !== CONTINUED_RUN) ?? this.events[0];
    if (start !== undefined) add(start.time, { kind: "start", label: "start" });
    for (const { time, data } of this.merged()) {
      const pr = prNumberOf(data?.["pr"]);
      add(time, { kind: "merge", label: pr === undefined ? "merged" : `PR ${pr}`, ...(pr === undefined ? {} : { pr }) });
    }
    for (const line of this.named("job.state").filter((found) => ["PARKED", "QUARANTINED"].includes(this.stateOf(found)))) {
      add(line.time, { kind: "park", label: `${endWords(this.stateOf(line), line.data?.["park"])}: ${oneLine(line.data?.["rule"])}` });
    }
    for (const line of this.events.filter(({ critical }) => critical === true)) add(line.time, { kind: "critical", label: this.lineWords(line, oneLine) });
    for (const { time, resumed } of this.restarts()) {
      const label = resumed === undefined ? "started again" : `picked up from step ${oneLine(resumed.number)} of ${oneLine(resumed.of)}`;
      add(resumed?.time ?? time, { kind: "restart", label });
    }
    for (const { kind, from, to } of this.waitSpans()) {
      if (kind !== "idle") points.push({ ms: from, endMs: to, kind: "wait", wait: kind, label: WAIT_WORDS[kind] });
    }
    for (const { from, to } of this.outages()) points.push({ ms: from, endMs: to, kind: "outage", label: "model unreachable" });
    for (const { service, from, to } of this.serviceOutages()) points.push({ ms: from, endMs: to, kind: "outage", label: `${service} not answering`, service });
    const stop = this.stop();
    if (stop !== undefined) add(stop.time, { kind: "stop", label: `stop: ${oneLine(stop.result)}` });
    return points.map((point, index) => ({ point, index })).sort((a, b) => a.point.ms - b.point.ms || a.index - b.index).map(({ point }) => point);
  }

  tone(): NightTone {
    if (this.criticalGroups().length > 0 || this.criticalJobs().length > 0) return "critical";
    const stop = this.stop();
    if (stop === undefined || stop.result !== "window_closed") return "cut_short";
    const { fixed, parked } = this.counts();
    if (fixed === 0) return "did_nothing";
    if (this.restarts().length > 0) return "recovered";
    if (this.outages().length > 0 || this.named("log.repaired").length > 0 || parked > fixed || this.redMainGate() !== undefined || this.signInStreaks().length > 0) return "rough";
    return "clean";
  }

  /**
   * The page's short title: one line of at most 10 words from fixed templates, keyed on how the night went. Every figure
   * is from the log. The full sentence is `headline`; this only names the night at a glance.
   */
  title(v: ValueText): string {
    const { fixed } = this.counts();
    const fixes = `${plural(fixed, "fix", "fixes")} merged`;
    const tone = this.tone();
    if (tone === "critical") {
      const count = Math.max(this.criticalCount(), 1);
      return `${plural(count, "critical item")} ${count === 1 ? "needs" : "need"} you, ${fixes}`;
    }
    if (tone === "cut_short") {
      const stop = this.stop();
      return stop === undefined ? `Cut short, ${fixes}` : `Cut short at ${v(this.time(stop.time))}, ${fixes}`;
    }
    if (tone === "did_nothing") return "Nothing merged tonight";
    if (tone === "recovered") return this.restarts().some(({ crashed }) => crashed) ? `Crashed and recovered, ${fixes}` : "Stopped and recovered";
    if (tone === "rough") return `Rough night, ${fixes}`;
    return `Quiet night, ${fixes}`;
  }

  /** The main reason nothing merged: the largest group of jobs that ended without a merge, held ones included. */
  private mainReason(v: ValueText): string | undefined {
    const groups = this.parkedGroups().map((group) => {
      const why = group.park === undefined ? v(short(group.reason, 100)) : PARK_WORDS[group.park];
      const state = STATE_WORDS[group.state] ?? v(group.state.toLowerCase());
      return { count: group.count, text: `${plural(group.count, "job")} ${group.count === 1 ? "was" : "were"} ${state} (${why})` };
    });
    const { held } = this.counts();
    if (held > 0) groups.push({ count: held, text: `${plural(held, "pull request")} ${held === 1 ? "was" : "were"} held for a person` });
    return groups.reduce<(typeof groups)[number] | undefined>((best, group) => (best === undefined || group.count > best.count ? group : best), undefined)?.text;
  }

  /**
   * One plain sentence from fixed templates, keyed on how the night went. Every figure is from the log. `toCheck` holds
   * the titles of the serious flags of Decide this morning: when nothing needs you, the sentence still names them, so it
   * never says nothing needs you beside a serious flag.
   */
  headline(v: ValueText, toCheck: readonly string[] = []): string {
    const { fixed, prs, parked } = this.counts();
    const urgent = this.needsYou(v).length;
    const check = toCheck.length === 1 ? `one thing to check: ${(toCheck[0] ?? "").toLowerCase()}` : `${toCheck.length} things to check`;
    const quiet = this.needsALook(v) === undefined ? "nothing needs you urgently" : "nothing is urgent, but something needs a look";
    const calm = toCheck.length === 0 ? quiet : check;
    const needs = urgent === 0 ? calm : `${plural(urgent, "thing")} ${urgent === 1 ? "needs" : "need"} you`;
    const work = workWords(fixed, prs, this.openCount("before"), this.openCount("after"));
    const parkedWords = parked === 0 ? "no job was parked" : `${plural(parked, "job")} ${parked === 1 ? "was" : "were"} parked`;
    const tone = this.tone();
    const outage = this.outageWords() ?? this.serviceOutageWords();
    // An outage that cost attempts, or one of SonarQube or GitHub, leads in plain words, unless a critical item does.
    if (outage !== undefined && this.criticalItems(v).length === 0) return `${outage}; the crew ${work}, ${parkedWords}, and ${needs}.`;
    if (tone === "critical") {
      // A critical job or a critical line leads; an outage or a held main has its own item, so it leads only alone.
      const items = this.criticalItems(v);
      const [first] = this.criticalGroups()[0] ?? [];
      const what = items[0]?.headline ?? (first === undefined ? "" : `${this.lineWords(first, v)}${this.aboutWords(first, v)} at ${this.time(first.time)}`);
      const count = Math.max(this.criticalCount(), 1);
      const more = count > 1 ? ` (and ${count - 1} more critical ${count === 2 ? "item" : "items"})` : "";
      return `Critical first: ${what}${more}; the crew also ${work}, ${parkedWords}, and ${needs}.`;
    }
    if (tone === "cut_short") {
      const stop = this.stop();
      const window = this.window();
      if (stop === undefined && window === undefined) return "Cut short: the log holds no lines of this run, so there is nothing to tell.";
      const why =
        stop === undefined
          ? `the log ends at ${this.time(new Date(window?.endMs ?? 0).toISOString())} with no recorded stop`
          : `the night stopped with ${v(stop.result)} at ${this.time(stop.time)}`;
      return `Cut short: ${why}; before that the crew ${work}, ${parkedWords}, and ${needs}.`;
    }
    if (tone === "did_nothing") {
      const reason = this.mainReason(v);
      return reason === undefined
        ? `Nothing merged tonight, and the log shows no job that ended either way; ${needs}.`
        : `Nothing merged tonight; the main reason: ${reason}, and ${needs}.`;
    }
    if (tone === "recovered") {
      const restarts = this.restarts();
      const crashed = restarts.some(({ crashed: down }) => down);
      const picked = restarts.every(({ resumed }) => resumed !== undefined) ? "picked up where it left off" : "started again";
      return `${crashed ? "Crashed" : "Stopped"} and recovered: the process went down ${restarts.length === 1 ? "once" : `${restarts.length} times`} and ${picked}; the crew ${work}, ${parkedWords}, and ${needs}.`;
    }
    if (tone === "rough") {
      const outage = this.outages().reduce((sum, { from, to }) => sum + (to - from), 0);
      const model = outage > 0 ? `, the model was unreachable for ${duration(outage)}` : "";
      const streak = this.signInStreakWords();
      return `Rough night: the crew ${work}, ${parkedWords}${model}${streak === undefined ? "" : `, ${streak}`}, and ${needs}.`;
    }
    return `${urgent === 0 ? "Quiet night, nobody woken" : "Quiet night"}: while you slept the crew ${work}, ${parkedWords} and ${needs}.`;
  }
}

const WAIT_WORDS: Readonly<Record<"pacing" | "scout" | "model" | "service" | "cooldown", string>> = {
  pacing: "waiting for pacing or a used-up limit",
  scout: "waiting for SonarQube or GitHub",
  model: "waiting for the model",
  service: "waiting out an outage of SonarQube or GitHub",
  cooldown: "cooling down after jobs in a row got no usable answer",
};

/**
 * True when SonarQube backs the word "fixed": the before and the after counts were read, and they show at least as many
 * fewer open issues as fixes were merged.
 */
export const sonarAgrees = (merged: number, before: number | undefined, after: number | undefined): boolean =>
  before !== undefined && after !== undefined && before - after >= merged;

/** What the before and after reads show, as "SonarQube shows 4 fewer open issues", or which count was not read. */
export function sonarShows(before: number | undefined, after: number | undefined): string {
  if (after === undefined) return "the after count was not read";
  if (before === undefined) return "the before count was not read";
  const fewer = before - after;
  if (fewer === 0) return "SonarQube shows no fewer open issues";
  return fewer > 0 ? `SonarQube shows ${fewer} fewer open ${fewer === 1 ? "issue" : "issues"}` : `SonarQube shows ${-fewer} more open ${fewer === -1 ? "issue" : "issues"}`;
}

/**
 * What the crew did, from the merge count and the SonarQube reads: "fixed 2 SonarQube issues and merged 2 pull requests"
 * only when SonarQube agrees, else "merged 5 fixes, and SonarQube shows 4 fewer open issues". It has no semicolon, so a
 * headline that holds it never has two in one sentence.
 */
export function workWords(merged: number, prs: number, before: number | undefined, after: number | undefined): string {
  if (sonarAgrees(merged, before, after)) return `fixed ${plural(merged, "SonarQube issue")} and merged ${plural(prs, "pull request")}`;
  return `merged ${plural(merged, "fix", "fixes")}, and ${sonarShows(before, after)}`;
}

/** How a `step.done` line ended, from its result `<step>: <result>`, such as `failed` or `skipped`. */
export const stepResultOf = ({ result }: LogLine): string | undefined => /^[a-z_]{1,30}: ([a-z]+)\b/u.exec(result)?.[1];

/** Results of a step that did its work. `skipped` passes an earlier failure on; `returned` discards the attempt. */
const RAN_RESULTS: ReadonlySet<string> = new Set(["passed", "failed", "parked", "held"]);

/** True when a `step.done` line did its work. A skipped step is never counted as work done. */
export const stepRan = (line: LogLine): boolean => RAN_RESULTS.has(stepResultOf(line) ?? "");

/** Ends that are failures. A skip or a superseded job was left alone on purpose. */
const FAILED_ENDS: ReadonlySet<string> = new Set(["PARKED", "QUARANTINED"]);

/** Critical lines with an item of their own in the Needs-you list. */
const OWN_ITEMS: ReadonlySet<string> = new Set(["model.unavailable", "merges.held_by_crew"]);

/** The crew's plain words for the critical lines it writes. A report never prints an event's name. */
const LINE_WORDS: Readonly<Record<string, string>> = {
  "crew.down": "the Watchdog found the crew down",
  "crew.incident": "the crew hit an unexpected error",
  "invariant.broken": "an invariant of the crew's state is broken",
  "job.stalled": "a job stopped moving",
  "mailbox.rebuilt": "the mailbox file was damaged and rebuilt",
  "model.unavailable": "the model could not be reached",
  "processes.alive": "a process from an earlier attempt was still alive",
};

/**
 * Why the crew held merges after a merge, in the words main-gate.ts writes: "could not be read (reason)" when it could
 * not be read, "went red" only for a complete reading whose status is ERROR. Older lines without `reading` say "is X".
 */
export function heldByCrewWords(data: LogLine["data"], v: ValueText): string {
  const pr = prNumberOf(data?.["pr"]);
  const after = pr === undefined ? "after a merge" : `after pull request ${pr}`;
  if (data?.["reading"] === "unread") return `main's gate could not be read ${after} (${v(data["reason"] ?? data["status"])}), so the crew held merges`;
  const status = oneLine(data?.["status"]);
  if (data?.["reading"] === "red" && status === "ERROR") return `main's gate went red ${after}, so the crew held merges`;
  return `main's gate was ${status === "" ? "not OK" : v(status)} ${after}, so the crew held merges`;
}

/** What needs a person, by kind, with the lines or the outage behind it. */
export type NeedKind = "critical" | "held" | "park" | "outage" | "main_gate";

export interface NeedItem extends ReportItem {
  readonly kind: NeedKind;
  /** For a held group the held jobs' lines; for a red main the gate's reading. */
  readonly lines?: readonly LogLine[];
  readonly outage?: Outage;
}
