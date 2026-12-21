import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { BehaviourVerdict } from "../adapters/types.js";
import { isAllowedLink, type LinkSettings } from "../domain/links.js";
import { hashLine, type LogLine } from "../runlog/chain.js";
import { listLogFiles, readCompleteLines, readEvents } from "../runlog/log-files.js";
import type { Mask } from "../runlog/mask.js";
import { writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";
import { buildComic } from "./comic.js";
import { CREW_NAME } from "./crew-name.js";
import { buildDashboard } from "./dashboard.js";
import type { VoiceOnPage } from "./page-parts.js";
import {
  CONTINUED_RUN,
  duration,
  NightStory,
  NO_FOLLOW_UPS,
  NOTHING_NEEDS_YOU,
  NOTHING_WENT_WELL,
  NOTHING_WENT_WRONG,
  utcClock,
  type CrewTally,
  type NightTone,
  type ReportChange,
  type ReportItem,
  type ReportLink,
  type TimelinePoint,
} from "./night-story.js";
import { list, oneLine, plain, type ValueText } from "./plain.js";
import { TokensAndValue, type SpendFacts } from "./tokens-and-value.js";
import { ChartFacts, flagsToCheck, type NightCharts } from "./night-charts.js";
import { dashboardFolderOf, writeCrewDashboard } from "./crew-dashboard.js";
import { writeStylesheet } from "./stylesheet.js";
import { NOTES_HEADING, operatorNoteOption } from "./operator-notes.js";

export { CONTINUED_RUN, NEW_RUN } from "./night-story.js";

/** Night health's first line when the team left a note: the log shows no break, but the night is not called untroubled. */
const NOTED_NIGHT = "The log shows no restart or repair; the team left a note about this night, under Notes from the team.";

export interface ReportTarget {
  readonly runsFolder: string;
  readonly runId: string;
  readonly mask: Mask;
  readonly timeZone?: string;
  /** The fork and the SonarQube project, for links. Without them the report names pull requests without links. */
  readonly links?: LinkSettings;
  /** Where a warning goes, such as the crew dashboard not written. Without it, standard error. */
  readonly warn?: (note: string) => void;
}

export interface ReportOptions {
  readonly links?: LinkSettings;
  /** The run's operator note, already filtered (`readOperatorNote`). Only when the file exists. */
  readonly operatorNote?: string;
  /** The run, when the log has no line of it. */
  readonly runId?: string;
}

/** How the log chain is checked. The README names the same command. */
export const VERIFY_COMMAND = "node dist/src/main.js verify-log";

/** Lines after which the crew waited, for pacing or for the window once a limit was used up. */
const PACING = new Set(["round.wait", "limit.reached"]);
const NO_ANSWER = "scout.wait";
const MODEL_WAIT = "model.wait";
/** A wait for SonarQube or GitHub to answer a probe again during an outage. */
const SERVICE_WAIT = new Set(["outage.wait", "http.limited"]);
/** A cool-down after jobs in a row got no usable answer. */
const COOLDOWN = "circuit.cooldown";
const ALIVE = "crew.alive";

const RUN_FILE_ID = /^[A-Za-z0-9._-]{1,100}$/u;

/** The files of one run's report, below the runs folder. */
export interface ReportFileNames {
  readonly markdown: string;
  readonly html: string;
  /** The comic strip, `<date>/comic-<run id>.svg`. */
  readonly comic: string;
  /** The voice note and its transcript, written best effort. */
  readonly wav: string;
  readonly transcript: string;
}

/**
 * The report files of a run: `<date>/morning-report-<run id>.md`, `.html` and the files beside them, the date being the
 * UTC date on which the run started. Two runs that start on one date each keep their own files.
 */
export function reportFiles(events: readonly LogLine[], runId: string): ReportFileNames {
  const date = (events[0]?.time ?? new Date().toISOString()).slice(0, 10);
  const id = RUN_FILE_ID.test(runId) && runId !== "." && runId !== ".." ? runId : runId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 100) || "unknown";
  return {
    markdown: `${date}/morning-report-${id}.md`,
    html: `${date}/morning-report-${id}.html`,
    comic: `${date}/comic-${id}.svg`,
    wav: `${date}/morning-report-${id}.wav`,
    transcript: `${date}/morning-report-${id}-voice.txt`,
  };
}

/** The dashboard's name for a Markdown report's name. */
export const dashboardOf = (markdownFile: string): string => markdownFile.replace(/\.md$/u, ".html");

/** A link in Markdown, only when it passes the last check. Labels are crew words and checked values. */
const markdownLinks = (links: readonly ReportLink[] | undefined, settings: LinkSettings): string => {
  const shown = (links ?? []).filter(({ url }) => isAllowedLink(url, settings)).map(({ label, url }) => `[${plain(label)}](${url})`);
  return shown.length === 0 ? "" : ` (${shown.join(", ")})`;
};

interface TimeSplit {
  readonly worked: number;
  readonly pacing: number;
  readonly noAnswer: number;
  readonly modelWait: number;
  /** Waiting out an outage of SonarQube or GitHub, apart from working time. */
  readonly serviceWait: number;
  /** Cool-downs after jobs in a row got no usable answer. */
  readonly cooldown: number;
  readonly idle: number;
  readonly down: number;
}

class Report {
  readonly story: NightStory;

  constructor(
    private readonly events: readonly LogLine[],
    timeZone: string | undefined,
    private readonly v: ValueText = plain,
    private readonly options: ReportOptions = {},
  ) {
    this.story = new NightStory(events, timeZone, options.links ?? {});
  }

  private get links(): LinkSettings {
    return this.options.links ?? {};
  }

  private chartsOnce: NightCharts | undefined;

  private charts(): NightCharts {
    this.chartsOnce ??= new ChartFacts(this.events, this.story, this.links).all(this.v);
    return this.chartsOnce;
  }

  /** The headline, which names the critical and serious flags of Decide this morning, so the two always agree. */
  private headline(): string {
    return this.story.headline(this.v, flagsToCheck(this.charts().flags).map(({ title }) => title));
  }

  private runId(): string {
    return this.events[0]?.run_id ?? this.options.runId ?? "unknown";
  }

  build(): string {
    const [first] = this.events;
    const note = this.options.operatorNote;
    const sections: [string, string[]][] = [
      ["Needs you", this.needsYou()],
      ...(note === undefined ? [] : [[NOTES_HEADING, [this.v(note)]] as [string, string[]]]),
      ["What went wrong", this.wentWrong()],
      ["Done", this.done()],
      ["What went well", this.wentWell()],
      ["Sign-offs", list(this.story.signOffs(), "No role left a line in the log.")],
      ["Night health", this.health()],
      ["Tokens and value", new TokensAndValue(this.events, this.v).lines()],
      ["SonarQube before and after", this.sonar()],
      ["Follow-ups", list(this.story.followUps(this.v), NO_FOLLOW_UPS)],
    ];
    const body = sections.flatMap(([title, lines], index) => [`## ${index + 1}. ${title}`, "", ...lines, ""]);
    const { html } = reportFiles(this.events, this.runId());
    return [
      `# ${CREW_NAME}: Morning Report`,
      "",
      this.headline(),
      "",
      `Run ${this.v(first?.run_id ?? this.options.runId)}, started at ${this.story.time(first?.time)}.`,
      "",
      ...body,
      `The dashboard of this night is \`runs/${html}\`. Check the log chain with \`${VERIFY_COMMAND}\`.`,
      "",
    ].join("\n");
  }

  private needsYou(): string[] {
    const items = this.story.needsYou(this.v);
    return list(
      items.map(({ text, links }) => `${text}${markdownLinks(links, this.links)}`),
      this.calm(),
    );
  }

  /** The Needs-you line when no item needs a person: what needs a look, else the calm words. */
  private calm(): string {
    return this.story.needsALook(this.v) ?? NOTHING_NEEDS_YOU;
  }

  private wentWrong(): string[] {
    const items = this.story.wentWrong(this.v);
    if (items.length > 0) return list(items, NOTHING_WENT_WRONG);
    const close = this.story.closestCall(this.v);
    return [NOTHING_WENT_WRONG, ...(close === undefined ? [] : ["", close])];
  }

  private done(): string[] {
    const lines = this.story.changes().map((change) => `${this.story.doneText(change, this.v)}${markdownLinks(NightStory.changeLinks(change), this.links)}`);
    return list(lines, "Nothing was merged.");
  }

  /** Wins first; jobs left alone on purpose after them, as they are neither a win nor a failure. */
  private wentWell(): string[] {
    const well = this.story.wentWell();
    const also = this.story.alsoHappened(this.v);
    return [...list(well, NOTHING_WENT_WELL), ...(also.length === 0 ? [] : ["", ...list(also, "")])];
  }

  facts(): ReportFacts {
    const { fixed, prs, parked, held } = this.story.counts();
    const urgent = this.story.criticalItems(this.v);
    const critical = this.story.criticalCount();
    const tokens = new TokensAndValue(this.events, this.v);
    const window = this.story.window();
    const stop = this.story.stop();
    const open = (when: "before" | "after"): string => {
      const count = this.story.openCount(when);
      return count === undefined ? "not read" : String(count);
    };
    const needs = this.story.needsYou(this.v);
    const look = this.story.needsALook(this.v);
    const note = this.options.operatorNote;
    const wrong = this.story.wentWrong(this.v);
    const well = this.story.wentWell();
    const also = this.story.alsoHappened(this.v);
    const follow = this.story.followUps(this.v);
    const close = wrong.length === 0 ? this.story.closestCall(this.v) : undefined;
    const changes = this.story.changes();
    const before = this.story.openCount("before");
    const after = this.story.openCount("after");
    const textItems = (lines: readonly string[]): ReportItem[] => lines.map((text) => ({ text }));
    return {
      runId: oneLine(this.events[0]?.run_id ?? this.options.runId),
      ...(stop === undefined ? {} : { stop: { reason: oneLine(stop.result), time: stop.time } }),
      fixed,
      held,
      parked,
      critical,
      headline: this.headline(),
      title: this.story.title(this.v),
      tone: this.story.tone(),
      needsYou: { empty: needs.length === 0, items: needs.length === 0 ? [{ text: this.calm() }] : needs },
      ...(look === undefined ? {} : { look }),
      operatorNote: note !== undefined,
      ...(note === undefined ? {} : { notes: note }),
      wentWrong: { empty: wrong.length === 0, items: textItems(wrong.length === 0 ? [NOTHING_WENT_WRONG] : wrong) },
      wentWell: { empty: well.length === 0, items: textItems(well.length === 0 ? [NOTHING_WENT_WELL] : well) },
      alsoHappened: also,
      changes,
      signOffs: this.story.signOffs(),
      crew: this.story.crewTally(),
      behaviour: this.story.behaviourTally(),
      ...(close === undefined ? {} : { closestCall: close }),
      followUps: { empty: follow.length === 0, items: textItems(follow.length === 0 ? [NO_FOLLOW_UPS] : follow) },
      timeline: this.story.timeline(),
      ...(window === undefined ? {} : { window: { start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString() } }),
      ...(before === undefined ? {} : { openBefore: before }),
      ...(after === undefined ? {} : { openAfter: after }),
      ...(window === undefined || this.events.length < 2 ? {} : { workedMs: this.timeSplit()?.worked ?? 0 }),
      cost: tokens.cost(),
      costPerFix: tokens.costPerMergedFix(),
      spend: tokens.spend(),
      charts: this.charts(),
      moments: this.moments(),
      glance: [
        { label: "SonarQube open before", value: open("before") },
        { label: "SonarQube open after", value: open("after") },
        { label: "Fixes merged", value: String(fixed) },
        { label: "Pull requests merged", value: String(prs) },
        { label: "Held for a person", value: String(held) },
        { label: "Jobs parked", value: String(parked) },
        { label: "Critical items", value: String(critical) },
        { label: "Run time", value: window === undefined ? "not known" : duration(window.endMs - window.startMs) },
        { label: "Cost", value: tokens.cost() },
      ],
      sections: [
        { id: "needs", title: "Needs you", lines: (needs.length === 0 ? [{ text: this.calm() }] : needs).map(bullet) },
        ...(note === undefined ? [] : [{ id: "notes" as const, title: NOTES_HEADING, lines: [this.v(note)] }]),
        { id: "wrong", title: "What went wrong", lines: wrong.length === 0 ? [NOTHING_WENT_WRONG, ...(close === undefined ? [] : [close])] : wrong.map((text) => `• ${text}`) },
        {
          id: "done",
          title: "Done",
          lines: [...changes.map((change) => bullet({ text: this.story.doneText(change, this.v), links: NightStory.changeLinks(change) })), ...(changes.length === 0 ? ["Nothing was merged."] : [])],
        },
        { id: "well", title: "What went well", lines: [...(well.length === 0 ? [NOTHING_WENT_WELL] : well.map((text) => `• ${text}`)), ...also.map((text) => `• ${text}`)] },
        { id: "health", title: "Night health", lines: forSlack(this.health()) },
        { id: "tokens", title: "Tokens and value", lines: forSlack(tokens.lines()) },
        { id: "sonar", title: "SonarQube before and after", lines: forSlack(this.sonar()) },
        { id: "follow", title: "Follow-ups", lines: follow.length === 0 ? [NO_FOLLOW_UPS] : follow.map((text) => `• ${text}`) },
      ],
      urgent: urgent.length,
    };
  }

  /** The Reviewer's refusals, the restarts and the exit-code streaks, with their times, for the comic strip. */
  private moments(): NightMoments {
    const refusals = this.story
      .named("step.done")
      .filter(({ data, result }) => data?.["step"] === "review" && result.startsWith("review: failed"))
      .map(({ time, job_id: job }) => {
        const file = this.story.named("job.state").findLast(({ job_id: id, data }) => id === job && data?.["file"] !== undefined)?.data?.["file"];
        return { time, ...(file === undefined ? {} : { file: oneLine(file) }) };
      });
    const text = (value: unknown): string | undefined => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined);
    const restarts = this.story.restarts().map(({ time, stoppedAt, crashed, resumed }) => {
      const stopped = text(stoppedAt);
      return {
        startedAt: time,
        crashed,
        ...(stopped === undefined ? {} : { stoppedAt: stopped }),
        ...(resumed === undefined ? {} : { resumedAt: resumed.time, step: oneLine(resumed.number), of: oneLine(resumed.of) }),
      };
    });
    const streaks = this.story.signInStreaks().map(({ from, count, code }) => ({ time: new Date(from).toISOString(), count, code: code ?? "" }));
    return { refusals, restarts, streaks };
  }

  private health(): string[] {
    const v = this.v;
    const repairs = this.story.named("log.repaired").map(({ time, result }) => `${this.story.time(time)} the log was repaired: ${v(result)}`);
    const cleared = this.story.named("processes.stopped").map(({ time, result }) => `${this.story.time(time)} leftover processes: ${v(result)}`);
    const stop = this.story.stop();
    const ending = stop === undefined ? "The run has no recorded stop." : `Last stop: ${v(stop.result)} at ${this.story.time(stop.time)}.`;
    const rounds = new Set(this.story.named("round.start").map(({ data }) => data?.["round"])).size;
    const usedUp = this.story.usedUp(v);
    const switched = this.story.mergesHeld();
    return [
      // A person's note means the night may not have gone as the log shows, so it is never called uninterrupted.
      ...list([...this.restarts(), ...repairs, ...cleared], this.options.operatorNote === undefined ? "No interruptions." : NOTED_NIGHT),
      "",
      `Rounds: ${rounds}.`,
      // Not a win when nothing ran, so it is health, not what went well.
      this.story.behaviourCounts(),
      this.timeLine(),
      `Limits used up: ${usedUp.length === 0 ? "none" : usedUp.join(", ")}.`,
      ...this.modelOutages(),
      ...this.story.serviceOutages().map(({ service, from, to, ended }) => `${service} not answering: ${Math.round((to - from) / 60_000)} min, from ${utcClock(from)} to ${utcClock(to)} (UTC)${ended ? "" : ", until the window's end"}.`),
      ...(switched === 0 ? [] : [`Merges held: ${switched} (switch on)`]),
      ending,
    ];
  }

  /** One line for the night: the total, the first start and the last end, in UTC. Nothing when the model was always reachable. */
  private modelOutages(): string[] {
    const outages = this.story.outages();
    const [first] = outages;
    const last = outages.at(-1);
    if (first === undefined || last === undefined) return [];
    const total = outages.reduce((sum, { from, to }) => sum + (to - from), 0);
    return [`Model unreachable: ${Math.round(total / 60_000)} min, from ${utcClock(first.from)} to ${utcClock(last.to)} (UTC).`];
  }

  /** Waits last until their `until` or the next line, whichever is first. Down time is the gap before each continued start. */
  private timeSplit(): TimeSplit | undefined {
    const times = this.events.map(({ time }) => Date.parse(time));
    const [start] = times;
    const end = times.at(-1);
    if (start === undefined || end === undefined || times.length < 2) return undefined;
    let pacing = 0;
    let idle = 0;
    let noAnswer = 0;
    let modelWait = 0;
    let serviceWait = 0;
    let cooldown = 0;
    let down = 0;
    // A wait ends at the next line that is not `crew.alive`, or at the last line when only those follow.
    const waitEnds: (number | undefined)[] = [];
    let following: number | undefined;
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      waitEnds[index] = following ?? (index < this.events.length - 1 ? end : undefined);
      if (this.events[index]?.event !== ALIVE) following = times[index];
    }
    this.events.forEach(({ event, result, data }, index) => {
      const at = times[index] ?? start;
      if (event === "crew.start" && result === CONTINUED_RUN && index > 0) down += Math.max(0, at - (times[index - 1] ?? at));
      const next = waitEnds[index];
      if (next === undefined) return;
      const until = Date.parse(String(data?.["until"]));
      const length = Math.max(0, (Number.isNaN(until) ? next : Math.min(until, next)) - at);
      if (PACING.has(event)) pacing += length;
      if (event === "crew.idle") idle += length;
      if (event === NO_ANSWER) noAnswer += length;
      if (event === MODEL_WAIT) modelWait += length;
      if (SERVICE_WAIT.has(event)) serviceWait += length;
      if (event === COOLDOWN) cooldown += length;
    });
    const worked = Math.max(0, end - start - pacing - idle - noAnswer - modelWait - serviceWait - cooldown - down);
    return { worked, pacing, noAnswer, modelWait, serviceWait, cooldown, idle, down };
  }

  private timeLine(): string {
    const split = this.timeSplit();
    if (split === undefined) return "Time: too little in the log to measure.";
    const parts = [
      `worked ${duration(split.worked)}`,
      `waited for pacing or a used-up limit ${duration(split.pacing)}`,
      `waited for SonarQube or GitHub to answer the scout or plan ${duration(split.noAnswer)}`,
      ...(split.modelWait > 0 ? [`waited for the model ${duration(split.modelWait)}`] : []),
      ...(split.serviceWait > 0 ? [`waited out SonarQube or GitHub outages ${duration(split.serviceWait)}`] : []),
      ...(split.cooldown > 0 ? [`cooled down after jobs in a row got no usable answer ${duration(split.cooldown)}`] : []),
      `idle ${duration(split.idle)}`,
      `down ${duration(split.down)}`,
    ];
    return `Time: ${parts.join(", ")}.`;
  }

  /** In the Night health form: "crashed at 03:12 EAT, picked up at 03:13 EAT from step 9 of 15 (review)". */
  private restarts(): string[] {
    const v = this.v;
    return this.story.restarts().map(({ time, stoppedAt, crashed, resumed }) => {
      if (stoppedAt === undefined) return `started again at ${this.story.time(time)}, and the log has nothing from before that`;
      const stopped = `${crashed ? "crashed" : "stopped"} at ${this.story.time(stoppedAt)}`;
      if (resumed === undefined) return `${stopped}, started again at ${this.story.time(time)}, but stopped again before it could continue`;
      const inRound = resumed.round === undefined ? "" : ` in round ${v(resumed.round)}`;
      return `${stopped}, picked up at ${this.story.time(resumed.time)} from step ${v(resumed.number)} of ${v(resumed.of)} (${v(resumed.step)})${inRound}`;
    });
  }

  private sonar(): string[] {
    const count = (when: "before" | "after"): string => {
      const open = this.story.openCount(when);
      return open === undefined ? "not read" : `${open} open issues`;
    };
    return [`- Before: ${count("before")}`, `- After: ${count("after")}`];
  }
}

export const buildReport = (events: readonly LogLine[], timeZone?: string, options: ReportOptions = {}): string =>
  new Report(events, timeZone, plain, options).build();

/** The report's sections for Slack, in the report's order. The ids let Slack decide what may be cut. */
export type ReportSectionId = "needs" | "notes" | "wrong" | "done" | "well" | "health" | "tokens" | "sonar" | "follow";

export interface ReportSection {
  readonly id: ReportSectionId;
  readonly title: string;
  /** Crew words and values from the log, one line each, with no Markdown. Slack still masks and escapes them. */
  readonly lines: readonly (string | ReportItem)[];
}

/** A list that is never empty: when nothing is in it, its one item is the crew's fixed line. */
export interface ReportList {
  readonly empty: boolean;
  readonly items: readonly ReportItem[];
}

/** Moments of the night with their UTC times, for the comic strip. Values are on one line, unescaped. */
export interface NightMoments {
  readonly refusals: readonly { readonly time: string; readonly file?: string }[];
  readonly restarts: readonly {
    readonly startedAt: string;
    readonly crashed: boolean;
    readonly stoppedAt?: string;
    readonly resumedAt?: string;
    readonly step?: string;
    readonly of?: string;
  }[];
  /** Candidates that ended in a row with one exit code, from the first one's time. Left out by older facts. */
  readonly streaks?: readonly { readonly time: string; readonly count: number; readonly code: string }[];
}

/** The figures and lines of a report, read from the log only. Part of no Markdown text. Values are on one line, unescaped. */
export interface ReportFacts {
  readonly runId: string;
  /** One short sentence on what needs a look when no item needs a person; with it the calm words are never written. */
  readonly look?: string;
  /** True when `runs/<date>/operator-notes.md` exists for this run: a person wrote about the night. Left out by a report made by hand. */
  readonly operatorNote?: boolean;
  /** The note's filtered text, shown under Notes from the team. */
  readonly notes?: string;
  readonly stop?: { readonly reason: string; readonly time: string };
  /** Jobs merged. Words say "fixed" only when SonarQube's before and after reads agree (`sonarAgrees`). */
  readonly fixed: number;
  /** Jobs held for a person, by policy or by the merge switch. Info, never a warning. */
  readonly held: number;
  readonly parked: number;
  readonly critical: number;
  /** One plain sentence from fixed templates. */
  readonly headline: string;
  /** The night page's short title, at most 10 words (`NightStory.title`); the headline goes under it. */
  readonly title?: string;
  readonly tone: NightTone;
  /** Most urgent first. */
  readonly needsYou: ReportList;
  readonly wentWrong: ReportList;
  readonly wentWell: ReportList;
  /** Jobs left alone on purpose (skipped, superseded): one line each with its count. Never a failure. */
  readonly alsoHappened: readonly string[];
  /** One per merged job. */
  readonly changes: readonly ReportChange[];
  readonly signOffs: readonly string[];
  /** What each role did, as figures: the sign-offs and the morning briefing are worded from it. */
  readonly crew: CrewTally;
  /** The last behaviour verdict of each job, counted. Left out by a report made by hand, such as a preview. */
  readonly behaviour?: Readonly<Record<BehaviourVerdict, number>>;
  /** Only when nothing went wrong, and only when the log holds a near miss. */
  readonly closestCall?: string;
  readonly followUps: ReportList;
  readonly timeline: readonly TimelinePoint[];
  /** The first and the last line of the run, UTC. */
  readonly window?: { readonly start: string; readonly end: string };
  readonly openBefore?: number;
  readonly openAfter?: number;
  readonly workedMs?: number;
  readonly cost: string;
  readonly costPerFix: string;
  /** The night's tokens and estimate as numbers, with how many runs reported them. */
  readonly spend: SpendFacts;
  /** Lanes, outcomes, the rule scorecard, suggestions and the flags of the decision panel. */
  readonly charts: NightCharts;
  /** Refusals and restarts with their times. Left out by a report made by hand, such as a preview. */
  readonly moments?: NightMoments;
  /** Critical items that lead the Needs-you list. */
  readonly urgent?: number;
  /** Label and value. More figures can be added here without changing the message. */
  readonly glance: readonly { readonly label: string; readonly value: string }[];
  readonly sections: readonly ReportSection[];
}

export const reportFacts = (events: readonly LogLine[], timeZone?: string, options: ReportOptions = {}): ReportFacts =>
  new Report(events, timeZone, oneLine, options).facts();

const bullet = (item: ReportItem): ReportItem => ({ ...item, text: `• ${item.text}` });

/** Markdown list lines as Slack lines: bullets for items, blank lines dropped. */
const forSlack = (lines: readonly string[]): string[] =>
  lines.filter((line) => line !== "").map((line) => (line.startsWith("  - ") ? `    ◦ ${line.slice(4)}` : line.startsWith("- ") ? `• ${line.slice(2)}` : line));

/** The hash of the newest line of the log, the head of the chain when the report was written. */
function lastLogHash(runsFolder: string): string | undefined {
  const newest = listLogFiles(runsFolder).at(-1);
  if (newest === undefined) return undefined;
  const last = readCompleteLines(runsFolder, newest).at(-1);
  return last === undefined ? undefined : hashLine(last);
}

/**
 * Uses nothing but the log. The folder is the UTC date on which the run started. Writes the Markdown report, the comic
 * strip and the HTML dashboard beside it, all masked and written atomically. Returns the Markdown report's path below the runs folder.
 */
export function writeMorningReport({ runsFolder, runId, mask, timeZone, links, warn }: ReportTarget): string {
  const events = readEvents(runsFolder, runId);
  const { markdown, comic } = reportFiles(events, runId);
  const options: ReportOptions = { runId, ...(links === undefined ? {} : { links }), ...operatorNoteOption(runsFolder, events) };
  writeFileAtomic(safePath(runsFolder, markdown), mask(buildReport(events, timeZone, options)));
  const facts = reportFacts(events, timeZone, options);
  writeFileAtomic(safePath(runsFolder, comic), mask(buildComic(facts, { ...(timeZone === undefined ? {} : { timeZone }), mask })));
  writeNightPage({ runsFolder, runId, mask, ...(timeZone === undefined ? {} : { timeZone }), ...(links === undefined ? {} : { links }) }, events, facts);
  // Best effort: the crew dashboard is derived, so a failure is a warning and the night's report stands.
  try {
    writeCrewDashboard({ runsFolder: dashboardFolderOf(runsFolder), mask, ...(timeZone === undefined ? {} : { timeZone }), ...(links === undefined ? {} : { links }) });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    (warn ?? warnOnStderr)(`the crew dashboard runs/index.html was not written: ${mask(why).split("\n", 1)[0] ?? ""}`);
  }
  return markdown;
}

/**
 * Writes the night page and the stylesheet it links, `report.css` in the runs folder. When the voice note of the run
 * exists beside it, the page plays it and shows its transcript. Its events and facts are read again when not given.
 */
export function writeNightPage(
  { runsFolder, runId, mask, timeZone, links }: ReportTarget,
  events: readonly LogLine[] = readEvents(runsFolder, runId),
  facts: ReportFacts = reportFacts(events, timeZone, { runId, ...(links === undefined ? {} : { links }), ...operatorNoteOption(runsFolder, events) }),
): void {
  const { markdown, html, wav, transcript } = reportFiles(events, runId);
  const hash = lastLogHash(runsFolder);
  const voice = voiceOf(runsFolder, wav, transcript);
  const page = buildDashboard(facts, {
    timeZone,
    links: links ?? {},
    mask,
    markdownFile: markdown,
    ...(hash === undefined ? {} : { lastHash: hash }),
    ...(voice === undefined ? {} : { voice }),
  });
  writeStylesheet(runsFolder);
  writeFileAtomic(safePath(runsFolder, html), mask(page));
}

/** The transcript's last line when it names the engine that made the briefing, as `transcriptOf` writes it. */
const ENGINE_CREDIT = /^Voices made offline by (Kokoro|flite)\.$/u;

/**
 * The briefing beside the page, by its file name, with its transcript lines when the transcript is there too. The line
 * that names the engine is taken out of the lines and shown as the transcript's small print.
 */
function voiceOf(runsFolder: string, wav: string, transcript: string): VoiceOnPage | undefined {
  if (!existsSync(safePath(runsFolder, wav))) return undefined;
  const text = safePath(runsFolder, transcript);
  const all = existsSync(text) ? readFileSync(text, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
  const engine = ENGINE_CREDIT.exec(all.at(-1) ?? "")?.[1];
  const lines = engine === undefined ? all : all.slice(0, -1);
  const seconds = wavSeconds(readFileSync(safePath(runsFolder, wav)));
  return { wav: basename(wav), lines, ...(engine === undefined ? {} : { credit: `voices made offline by ${engine}` }), ...(seconds === undefined ? {} : { seconds }) };
}

/** A WAV file's length from its `fmt ` byte rate and its `data` size, or undefined when the header is not a plain RIFF WAVE. */
export function wavSeconds(bytes: Buffer): number | undefined {
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WAVE") return undefined;
  let byteRate: number | undefined;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = bytes.toString("latin1", at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    if (id === "fmt " && size >= 16 && at + 24 <= bytes.length) byteRate = bytes.readUInt32LE(at + 16);
    if (id === "data") {
      const data = Math.min(size, bytes.length - at - 8);
      return byteRate === undefined || byteRate === 0 ? undefined : data / byteRate;
    }
    at += 8 + size + (size % 2);
  }
  return undefined;
}

const warnOnStderr = (note: string): void => {
  process.stderr.write(`Warning: ${note}\n`);
};

