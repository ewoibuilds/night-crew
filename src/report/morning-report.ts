import { BEHAVIOUR_VERDICTS } from "../adapters/types.js";
import { behaviourWords } from "../domain/behaviour.js";
import type { LogLine } from "../runlog/chain.js";
import { readEvents } from "../runlog/log-files.js";
import type { Mask } from "../runlog/mask.js";
import { writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";
import { localTime } from "./local-time.js";
import { list, oneLine, plain, plural, type ValueText } from "./plain.js";
import { TokensAndValue } from "./tokens-and-value.js";

export interface ReportTarget {
  readonly runsFolder: string;
  readonly runId: string;
  readonly mask: Mask;
  readonly timeZone?: string;
}

/** The result of a `crew.start` line that begins a new run. */
export const NEW_RUN = "new run";

/** The result of a `crew.start` line that goes on with an interrupted run. */
export const CONTINUED_RUN = "continued run";

const NOT_FINISHED = new Set(["PARKED", "QUARANTINED", "SUPERSEDED", "SKIPPED"]);

/** A job held for a person is neither a failure nor a warning: its pull request waits for a decision. */
const HELD = "HELD_FOR_PERSON";

const LIMIT_NAMES: Readonly<Record<string, string>> = {
  jobs: "jobs",
  fixerRuns: "Fixer runs",
  pullRequests: "pull requests",
  merges: "merges",
};

/** Lines after which the crew waited, for pacing or for the window once a limit was used up. */
const PACING = new Set(["round.wait", "limit.reached"]);

/** Lines after which the crew waited for an outside service to answer the scout or plan. */
const NO_ANSWER = "scout.wait";

/** Lines after which the crew waited for the model to be reachable again. */
const MODEL_WAIT = "model.wait";

/** A time of day in UTC, such as 01:10. */
const utcClock = (ms: number): string => new Date(ms).toISOString().slice(11, 16);

/** Lines that say the crew is awake. They never end a wait. */
const ALIVE = "crew.alive";

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
  return minutes >= 1 ? `${minutes} min` : `${Math.round(ms / 1000)} s`;
}

class Report {
  constructor(
    private readonly events: readonly LogLine[],
    private readonly timeZone: string | undefined,
    private readonly v: ValueText = plain,
  ) {}

  build(): string {
    const [first] = this.events;
    const sections: [string, string[]][] = [
      ["Critical items", this.critical()],
      ["Done", this.done()],
      ["Held for a person", this.held()],
      ["Parked and why", this.parked()],
      ["Night health", this.health()],
      ["Tokens and value", new TokensAndValue(this.events, this.v).lines()],
      ["SonarQube before and after", this.sonar()],
    ];
    const body = sections.flatMap(([title, lines], index) => [`## ${index + 1}. ${title}`, "", ...lines, ""]);
    return ["# Morning Report", "", `Run ${this.v(first?.run_id)}, started at ${this.time(first?.time)}.`, "", ...body].join("\n");
  }

  private time(utc: unknown): string {
    return typeof utc === "string" ? localTime(utc, this.timeZone) : "an unknown time";
  }

  private named(event: string): LogLine[] {
    return this.events.filter((line) => line.event === event);
  }

  /** For Slack: lines with one cause, the same job and the same first line of note, are one item naming every event. */
  criticalItems(): string[] {
    const groups = new Map<string, LogLine[]>();
    this.events
      .filter(({ critical }) => critical === true)
      .forEach((line, index) => {
        const note = noteOf(line);
        const key = note === undefined || note === "" ? `#${index}` : `${line.job_id ?? ""}\n${note}`;
        groups.set(key, [...(groups.get(key) ?? []), line]);
      });
    return [...groups.values()].flatMap(([first, ...others]) => {
      if (first === undefined) return [];
      const { time, data } = first;
      const about = data?.["file"] === undefined ? "" : ` ${this.v(data["rule"])} in ${this.v(data["file"])}`;
      const events = [first, ...others].map(({ event, result }) => `${this.v(event)} ${this.v(result)}`).join(", ");
      const note = noteOf(first);
      return [`${this.time(time)}${about} ${events}${note === undefined ? "" : `: ${this.v(note)}`}`];
    });
  }

  /**
   * For Slack: jobs that ended in the same state for the same reason are one line with the count, the files and the
   * rules. The reason is the note without the job's own file at its start, so notes that name their file group too.
   * The groups are in the order of their first job, oldest first.
   */
  parkedGroups(): string[] {
    const groups = new Map<string, { result: string; reason: string; note: string; files: string[]; rules: string[]; count: number }>();
    for (const { result, data } of this.named("job.state").filter(({ data: facts }) => NOT_FINISHED.has(String(facts?.["state"])))) {
      const file = oneLine(data?.["file"]);
      const rule = oneLine(data?.["rule"]);
      const note = oneLine(data?.["note"]);
      const reason = note.startsWith(`${file} `) ? note.slice(file.length + 1) : note;
      const key = `${result}\n${reason}`;
      const group = groups.get(key) ?? { result, reason, note, files: [], rules: [], count: 0 };
      if (!group.files.includes(file)) group.files.push(file);
      if (!group.rules.includes(rule)) group.rules.push(rule);
      group.count += 1;
      groups.set(key, group);
    }
    return [...groups.values()].map(({ result, reason, note, files, rules, count }) => {
      if (count === 1) return `${this.v(result)} ${this.v(rules[0])} in ${this.v(files[0])}: ${this.v(note)}`;
      const where = `${plural(files.length, "file")} (${this.v(shortList(files, 3))})`;
      return `${this.v(result)}: ${count} issues in ${where}, rules ${this.v(shortList(sharedPrefix(rules), 5))}: ${this.v(reason)}`;
    });
  }

  /**
   * Held jobs grouped by why they are held: one line per kind of change held by policy, and one for the switch, each
   * with the numbers of their pull requests.
   */
  private heldGroups(): string[] {
    const groups = new Map<string, string[]>();
    for (const { data } of this.named("job.state").filter(({ data: facts }) => facts?.["state"] === HELD)) {
      const reason = data?.["held"] === "switch" ? "merges were switched off (state/HOLD_MERGES)" : `by policy, ${this.v(data?.["kind"])} changes are pr-only`;
      const pr = data?.["pr"];
      const prs = groups.get(reason) ?? [];
      if (pr !== undefined && pr !== null) prs.push(this.v(pr));
      groups.set(reason, prs);
    }
    return [...groups].map(([reason, prs]) => `${reason}: pull ${prs.length === 1 ? "request" : "requests"} ${prs.length === 0 ? "not recorded" : prs.join(", ")}`);
  }

  /** Jobs the merge switch held. */
  private mergesHeld(): number {
    const held = this.named("job.state").filter(({ data }) => data?.["state"] === HELD && data["held"] === "switch");
    return new Set(held.map(({ job_id: job }) => job)).size;
  }

  private heldCount(): number {
    return [...this.lastStates().values()].filter((state) => state === HELD).length;
  }

  /** The grouped lines, then how many merges the switch held, when it held any. */
  private held(): string[] {
    const switched = this.mergesHeld();
    return [...list(this.heldGroups(), "Nothing was held."), ...(switched === 0 ? [] : ["", `Merges held: ${switched} (switch on)`])];
  }

  /** The last state of each job. */
  private lastStates(): Map<string, string> {
    const states = new Map<string, string>();
    for (const { job_id: job, data } of this.named("job.state")) if (job !== null) states.set(job, String(data?.["state"]));
    return states;
  }

  facts(): ReportFacts {
    const merged = this.named("job.state").filter(({ data }) => data?.["state"] === "MERGED");
    const fixed = new Set(merged.map(({ job_id: job }) => job)).size;
    const prs = new Set(merged.map(({ data }) => data?.["pr"]).filter((pr) => pr !== undefined && pr !== null));
    const parked = [...this.lastStates().values()].filter((state) => state === "PARKED" || state === "QUARANTINED").length;
    const critical = this.criticalItems();
    const tokens = new TokensAndValue(this.events, this.v);
    const times = this.events.map(({ time }) => Date.parse(time)).filter((ms) => !Number.isNaN(ms));
    const first = times[0];
    const last = times.at(-1);
    const stop = this.named("crew.stop").at(-1);
    const open = (when: "before" | "after"): string => {
      const count = this.openCount(when);
      return count === undefined ? "not read" : String(count);
    };
    return {
      runId: oneLine(this.events[0]?.run_id),
      ...(stop === undefined ? {} : { stop: { reason: oneLine(stop.result), time: stop.time } }),
      fixed,
      held: this.heldCount(),
      parked,
      critical: critical.length,
      glance: [
        { label: "SonarQube open before", value: open("before") },
        { label: "SonarQube open after", value: open("after") },
        { label: "Issues fixed", value: String(fixed) },
        { label: "Pull requests merged", value: String(prs.size) },
        { label: "Held for a person", value: String(this.heldCount()) },
        { label: "Jobs parked", value: String(parked) },
        { label: "Critical items", value: String(critical.length) },
        { label: "Run time", value: first === undefined || last === undefined ? "not known" : duration(last - first) },
        { label: "Cost", value: tokens.cost() },
      ],
      sections: [
        { id: "critical", title: "Critical items", lines: critical.length > 0 ? critical.map((item) => `• ${item}`) : ["None."] },
        { id: "done", title: "Done", lines: forSlack(this.done()) },
        { id: "held", title: "Held for a person", lines: forSlack(this.held()) },
        { id: "parked", title: "Parked and why", lines: forSlack(list(this.parkedGroups(), "Nothing was parked.")) },
        { id: "health", title: "Night health", lines: forSlack(this.health()) },
        { id: "tokens", title: "Tokens and value", lines: forSlack(tokens.lines()) },
        { id: "sonar", title: "SonarQube before and after", lines: forSlack(this.sonar()) },
      ],
    };
  }

  private critical(): string[] {
    const items = this.events.filter(({ critical }) => critical === true);
    const lines = items.map(({ time, event, result, data }) => {
      const about = data?.["file"] === undefined ? "" : ` ${this.v(data["rule"])} in ${this.v(data["file"])}`;
      const why = data?.["note"] === undefined ? "" : `: ${this.v(data["note"])}`;
      return `${this.time(time)}${about} ${this.v(event)} ${this.v(result)}${why}`;
    });
    return list(lines, "None.");
  }

  /** The last behaviour verdict of each job, from its `break` steps. */
  private behaviours(): Map<string, string> {
    const found = new Map<string, string>();
    for (const { job_id: job, data } of this.named("step.done")) {
      if (job !== null && data?.["step"] === "break" && typeof data["behaviour"] === "string") found.set(job, data["behaviour"]);
    }
    return found;
  }

  /** The data of each `step` line of one job, in order. */
  private stepData(job: string, step: string): NonNullable<LogLine["data"]>[] {
    return this.named("step.done").flatMap(({ job_id: id, data }) => (id === job && data?.["step"] === step ? [data] : []));
  }

  /** Which candidate was merged and why the one before it failed, and whether the branch was updated and retested. */
  private mergeFacts(job: string | null): string {
    if (job === null) return "";
    const facts: string[] = [];
    const began = this.stepData(job, "begin_attempt").at(-1);
    const candidate = began?.["candidate"];
    if (typeof candidate === "number") {
      facts.push(`candidate ${candidate} of ${this.v(began?.["candidates"])}`);
      const before = this.stepData(job, "decide").findLast((data) => data["candidate"] === candidate - 1);
      if (before?.["candidate_failed"] !== undefined) facts.push(`candidate ${candidate - 1} failed because ${this.v(before["candidate_failed"])}`);
    }
    if (this.stepData(job, "merge").at(-1)?.["updated"] === true) facts.push("updated to the latest main and retested");
    return facts.map((fact) => `; ${fact}`).join("");
  }

  private done(): string[] {
    const behaviours = this.behaviours();
    const merged = this.named("job.state").filter(({ data }) => data?.["state"] === "MERGED");
    const lines = merged.map(({ time, data, job_id: job }) => {
      const check = behaviourWords(job === null ? undefined : behaviours.get(job));
      const where = `${this.v(data?.["rule"])} in ${this.v(data?.["file"])}, merged in pull request ${this.v(data?.["pr"])} at ${this.time(time)}`;
      return `${where}; behaviour check: ${check}${this.mergeFacts(job)}`;
    });
    const counts = BEHAVIOUR_VERDICTS.map((verdict) => `${[...behaviours.values()].filter((found) => found === verdict).length} ${behaviourWords(verdict)}`);
    return [...list(lines, "Nothing was merged."), "", `Behaviour check: ${counts.join(", ")}.`];
  }

  private parked(): string[] {
    const ended = this.named("job.state").filter(({ data }) => NOT_FINISHED.has(String(data?.["state"])));
    return list(
      ended.map(({ result, data }) => `${this.v(result)} ${this.v(data?.["rule"])} in ${this.v(data?.["file"])}: ${this.v(data?.["note"])}`),
      "Nothing was parked.",
    );
  }

  private health(): string[] {
    const repairs = this.named("log.repaired").map(({ time, result }) => `${this.time(time)} the log was repaired: ${this.v(result)}`);
    const cleared = this.named("processes.stopped").map(({ time, result }) => `${this.time(time)} leftover processes: ${this.v(result)}`);
    const stop = this.named("crew.stop").at(-1);
    const ending = stop === undefined ? "The run has no recorded stop." : `Last stop: ${this.v(stop.result)} at ${this.time(stop.time)}.`;
    const rounds = new Set(this.named("round.start").map(({ data }) => data?.["round"])).size;
    return [
      ...list([...this.restarts(), ...repairs, ...cleared], "No interruptions."),
      "",
      `Rounds: ${rounds}.`,
      this.timeSplit(),
      this.usedUp(),
      ...this.modelOutages(),
      ending,
    ];
  }

  /**
   * Each outage of the model lasts from its `model.unavailable` line to the `model.reachable` line after it, or to the
   * last line of the log when the model never came back. One line for the night: the total, the first start and the last
   * end, in UTC. Nothing when the model was always reachable.
   */
  private modelOutages(): string[] {
    const times = this.events.map(({ time }) => Date.parse(time)).filter((ms) => !Number.isNaN(ms));
    const end = times.at(-1);
    const at = (value: unknown, fallback: string): number => {
      const ms = Date.parse(typeof value === "string" ? value : fallback);
      return Number.isNaN(ms) ? Date.parse(fallback) : ms;
    };
    let total = 0;
    let first: number | undefined;
    let last: number | undefined;
    let open: number | undefined;
    for (const { event, time, data } of this.events) {
      if (event === "model.unavailable" && open === undefined) {
        open = at(data?.["since"], time);
        first ??= open;
      } else if (event === "model.reachable" && open !== undefined) {
        last = Math.max(open, at(data?.["until"], time));
        total += last - open;
        open = undefined;
      }
    }
    if (open !== undefined) {
      last = Math.max(open, end ?? open);
      total += last - open;
    }
    if (first === undefined || last === undefined) return [];
    return [`Model unreachable: ${Math.round(total / 60_000)} min, from ${utcClock(first)} to ${utcClock(last)} (UTC).`];
  }

  /** Waits last until their `until` or the next line, whichever is first. Down time is the gap before each continued start. */
  private timeSplit(): string {
    const times = this.events.map(({ time }) => Date.parse(time));
    const [start] = times;
    const end = times.at(-1);
    if (start === undefined || end === undefined || times.length < 2) return "Time: too little in the log to measure.";
    let pacing = 0;
    let idle = 0;
    let noAnswer = 0;
    let modelWait = 0;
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
    });
    const worked = Math.max(0, end - start - pacing - idle - noAnswer - modelWait - down);
    const parts = [
      `worked ${duration(worked)}`,
      `waited for pacing or a used-up limit ${duration(pacing)}`,
      `waited for SonarQube or GitHub to answer the scout or plan ${duration(noAnswer)}`,
      ...(modelWait > 0 ? [`waited for the model ${duration(modelWait)}`] : []),
      `idle ${duration(idle)}`,
      `down ${duration(down)}`,
    ];
    return `Time: ${parts.join(", ")}.`;
  }

  private usedUp(): string {
    const seen = new Map<string, LogLine>();
    for (const line of this.named("limit.reached")) {
      const limit = String(line.data?.["limit"]);
      if (!seen.has(limit)) seen.set(limit, line);
    }
    if (seen.size === 0) return "Limits used up: none.";
    const named = [...seen].map(([limit, { data }]) => {
      const name = this.v(LIMIT_NAMES[limit] ?? limit);
      const heldBy = data?.["held_by"];
      if (heldBy !== undefined) return `${name} at ${this.time(data?.["at"])} (${this.v(heldBy)})`;
      return `all ${this.v(data?.["max"])} ${name} at ${this.time(data?.["at"])}`;
    });
    return `Limits used up: ${named.join(", ")}.`;
  }

  /** A restart can be cut short too, so every continued start is listed, whether or not it got as far as resuming. */
  private restarts(): string[] {
    const marks = this.events.filter(({ event }) => event === "crew.start" || event === "crew.resumed");
    return marks.flatMap((start, index) => {
      if (start.event !== "crew.start" || start.result !== CONTINUED_RUN) return [];
      const next = marks[index + 1];
      return [this.restart(start, next?.event === "crew.resumed" ? next : undefined)];
    });
  }

  private restart({ time, data }: LogLine, resumed: LogLine | undefined): string {
    if (data?.["stopped_at"] === undefined) return `started again at ${this.time(time)}, and the log has nothing from before that`;
    const stopped = `${data["crashed"] === true ? "crashed" : "stopped"} at ${this.time(data["stopped_at"])}`;
    if (resumed === undefined) return `${stopped}, started again at ${this.time(time)}, but stopped again before it could continue`;
    const { number, of, step, round } = resumed.data ?? {};
    const inRound = round === undefined ? "" : ` in round ${this.v(round)}`;
    return `${stopped}, picked up at ${this.time(resumed.time)} from step ${this.v(number)} of ${this.v(of)} (${this.v(step)})${inRound}`;
  }

  private sonar(): string[] {
    // Every round reads a count before its jobs. The night's "before" is the one of round 1.
    const count = (when: "before" | "after"): string => {
      const open = this.openCount(when);
      return open === undefined ? "not read" : `${open} open issues`;
    };
    return [`- Before: ${count("before")}`, `- After: ${count("after")}`];
  }

  private openCount(when: "before" | "after"): number | undefined {
    const lines = this.named("sonar.count").filter(({ data }) => data?.["when"] === when);
    const first = lines.find(({ data }) => (data?.["round"] ?? 1) === 1);
    const open = (when === "before" ? first : lines.at(-1))?.data?.["open"];
    return typeof open === "number" ? open : undefined;
  }
}

export const buildReport = (events: readonly LogLine[], timeZone?: string): string => new Report(events, timeZone).build();

/** The report's sections for Slack, in the report's order. The ids let Slack decide what may be cut. */
export type ReportSectionId = "critical" | "done" | "held" | "parked" | "health" | "tokens" | "sonar";

export interface ReportSection {
  readonly id: ReportSectionId;
  readonly title: string;
  /** Crew words and values from the log, one line each, with no Markdown. Slack still masks and escapes them. */
  readonly lines: readonly string[];
}

/** The figures and lines of a report, read from the log only. Part of no Markdown text. */
export interface ReportFacts {
  readonly runId: string;
  readonly stop?: { readonly reason: string; readonly time: string };
  readonly fixed: number;
  /** Jobs held for a person, by policy or by the merge switch. Info, never a warning. */
  readonly held: number;
  readonly parked: number;
  readonly critical: number;
  /** Label and value. More figures can be added here without changing the message. */
  readonly glance: readonly { readonly label: string; readonly value: string }[];
  readonly sections: readonly ReportSection[];
}

export const reportFacts = (events: readonly LogLine[], timeZone?: string): ReportFacts => new Report(events, timeZone, oneLine).facts();

/** The first line of a note, when the line has one. */
function noteOf({ data }: LogLine): string | undefined {
  if (data?.["note"] === undefined) return undefined;
  return (String(data["note"]).split("\n", 1)[0] ?? "").trim();
}

/** At most `shown` names, then how many more. */
const shortList = (names: readonly string[], shown: number): string =>
  names.length <= shown ? names.join(", ") : `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;

/** `githubactions:S8541, S8544`: a prefix shared with the rule before is written once. */
const sharedPrefix = (rules: readonly string[]): string[] =>
  rules.map((rule, index) => {
    const prefix = rule.includes(":") ? rule.slice(0, rule.indexOf(":") + 1) : "";
    return index > 0 && prefix !== "" && rules[index - 1]?.startsWith(prefix) === true ? rule.slice(prefix.length) : rule;
  });

/** Markdown list lines as Slack lines: bullets for items, blank lines dropped. */
const forSlack = (lines: readonly string[]): string[] =>
  lines.filter((line) => line !== "").map((line) => (line.startsWith("  - ") ? `    ◦ ${line.slice(4)}` : line.startsWith("- ") ? `• ${line.slice(2)}` : line));

/** Uses nothing but the log. The folder is the UTC date on which the run started. */
export function writeMorningReport({ runsFolder, runId, mask, timeZone }: ReportTarget): string {
  const events = readEvents(runsFolder, runId);
  const date = (events[0]?.time ?? new Date().toISOString()).slice(0, 10);
  const file = `${date}/morning-report.md`;
  writeFileAtomic(safePath(runsFolder, file), mask(buildReport(events, timeZone)));
  return file;
}
