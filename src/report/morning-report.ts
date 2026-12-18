import { BEHAVIOUR_VERDICTS } from "../adapters/types.js";
import { behaviourWords } from "../domain/behaviour.js";
import type { LogLine } from "../runlog/chain.js";
import { readEvents } from "../runlog/log-files.js";
import type { Mask } from "../runlog/mask.js";
import { writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";
import { localTime } from "./local-time.js";
import { list, plain } from "./plain.js";
import { TokensAndValue } from "./tokens-and-value.js";

export interface ReportTarget {
  readonly runsFolder: string;
  readonly runId: string;
  readonly mask: Mask;
  readonly timeZone?: string;
}

/** The result of a `crew.start` line that goes on with an interrupted run. */
export const CONTINUED_RUN = "continued run";

const NOT_FINISHED = new Set(["PARKED", "QUARANTINED", "SUPERSEDED", "SKIPPED"]);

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
  ) {}

  build(): string {
    const [first] = this.events;
    const sections: [string, string[]][] = [
      ["Critical items", this.critical()],
      ["Done", this.done()],
      ["Parked and why", this.parked()],
      ["Night health", this.health()],
      ["Tokens and value", new TokensAndValue(this.events).lines()],
      ["SonarQube before and after", this.sonar()],
    ];
    const body = sections.flatMap(([title, lines], index) => [`## ${index + 1}. ${title}`, "", ...lines, ""]);
    return ["# Morning Report", "", `Run ${plain(first?.run_id)}, started at ${this.time(first?.time)}.`, "", ...body].join("\n");
  }

  private time(utc: unknown): string {
    return typeof utc === "string" ? localTime(utc, this.timeZone) : "an unknown time";
  }

  private named(event: string): LogLine[] {
    return this.events.filter((line) => line.event === event);
  }

  private critical(): string[] {
    const items = this.events.filter(({ critical }) => critical === true);
    const lines = items.map(({ time, event, result, data }) => {
      const about = data?.["file"] === undefined ? "" : ` ${plain(data["rule"])} in ${plain(data["file"])}`;
      const why = data?.["note"] === undefined ? "" : `: ${plain(data["note"])}`;
      return `${this.time(time)}${about} ${plain(event)} ${plain(result)}${why}`;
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

  private done(): string[] {
    const behaviours = this.behaviours();
    const merged = this.named("job.state").filter(({ data }) => data?.["state"] === "MERGED");
    const lines = merged.map(({ time, data, job_id: job }) => {
      const check = behaviourWords(job === null ? undefined : behaviours.get(job));
      return `${plain(data?.["rule"])} in ${plain(data?.["file"])}, merged in pull request ${plain(data?.["pr"])} at ${this.time(time)}; behaviour check: ${check}`;
    });
    const counts = BEHAVIOUR_VERDICTS.map((verdict) => `${[...behaviours.values()].filter((found) => found === verdict).length} ${behaviourWords(verdict)}`);
    return [...list(lines, "Nothing was merged."), "", `Behaviour check: ${counts.join(", ")}.`];
  }

  private parked(): string[] {
    const ended = this.named("job.state").filter(({ data }) => NOT_FINISHED.has(String(data?.["state"])));
    return list(
      ended.map(({ result, data }) => `${plain(result)} ${plain(data?.["rule"])} in ${plain(data?.["file"])}: ${plain(data?.["note"])}`),
      "Nothing was parked.",
    );
  }

  private health(): string[] {
    const repairs = this.named("log.repaired").map(({ time, result }) => `${this.time(time)} the log was repaired: ${plain(result)}`);
    const cleared = this.named("processes.stopped").map(({ time, result }) => `${this.time(time)} leftover processes: ${plain(result)}`);
    const stop = this.named("crew.stop").at(-1);
    const ending = stop === undefined ? "The run has no recorded stop." : `Last stop: ${plain(stop.result)} at ${this.time(stop.time)}.`;
    const rounds = new Set(this.named("round.start").map(({ data }) => data?.["round"])).size;
    return [
      ...list([...this.restarts(), ...repairs, ...cleared], "No interruptions."),
      "",
      `Rounds: ${rounds}.`,
      this.timeSplit(),
      this.usedUp(),
      ending,
    ];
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
    });
    const worked = Math.max(0, end - start - pacing - idle - noAnswer - down);
    const parts = [
      `worked ${duration(worked)}`,
      `waited for pacing or a used-up limit ${duration(pacing)}`,
      `waited for SonarQube or GitHub to answer the scout or plan ${duration(noAnswer)}`,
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
      const name = plain(LIMIT_NAMES[limit] ?? limit);
      const heldBy = data?.["held_by"];
      if (heldBy !== undefined) return `${name} at ${this.time(data?.["at"])} (${plain(heldBy)})`;
      return `all ${plain(data?.["max"])} ${name} at ${this.time(data?.["at"])}`;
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
    const inRound = round === undefined ? "" : ` in round ${plain(round)}`;
    return `${stopped}, picked up at ${this.time(resumed.time)} from step ${plain(number)} of ${plain(of)} (${plain(step)})${inRound}`;
  }

  private sonar(): string[] {
    // Every round reads a count before its jobs. The night's "before" is the one of round 1.
    const count = (when: string): string => {
      const lines = this.named("sonar.count").filter(({ data }) => data?.["when"] === when);
      const first = lines.find(({ data }) => (data?.["round"] ?? 1) === 1);
      const open = (when === "before" ? first : lines.at(-1))?.data?.["open"];
      return typeof open === "number" ? `${open} open issues` : "not read";
    };
    return [`- Before: ${count("before")}`, `- After: ${count("after")}`];
  }
}

export const buildReport = (events: readonly LogLine[], timeZone?: string): string => new Report(events, timeZone).build();

/** Uses nothing but the log. The folder is the UTC date on which the run started. */
export function writeMorningReport({ runsFolder, runId, mask, timeZone }: ReportTarget): string {
  const events = readEvents(runsFolder, runId);
  const date = (events[0]?.time ?? new Date().toISOString()).slice(0, 10);
  const file = `${date}/morning-report.md`;
  writeFileAtomic(safePath(runsFolder, file), mask(buildReport(events, timeZone)));
  return file;
}
