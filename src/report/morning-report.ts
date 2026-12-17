import type { LogLine } from "../runlog/chain.js";
import { readEvents } from "../runlog/log-files.js";
import type { Mask } from "../runlog/mask.js";
import { writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";
import { localTime } from "./local-time.js";

export interface ReportTarget {
  readonly runsFolder: string;
  readonly runId: string;
  readonly mask: Mask;
  readonly timeZone?: string;
}

/** The result of a `crew.start` line that goes on with an interrupted run. */
export const CONTINUED_RUN = "continued run";

const NOT_FINISHED = new Set(["PARKED", "QUARANTINED", "SUPERSEDED", "SKIPPED"]);

/** Text in the log can come from outside, so it must not be able to shape the report. */
const plain = (value: unknown): string =>
  String(value ?? "unknown")
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|#]/g, String.raw`\$&`);

const list = (lines: readonly string[], none: string): string[] => (lines.length > 0 ? lines.map((line) => `- ${line}`) : [none]);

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
      ["Spend and limits", this.spend()],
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

  private done(): string[] {
    const merged = this.named("job.state").filter(({ data }) => data?.["state"] === "MERGED");
    return list(
      merged.map(({ time, data }) => `${plain(data?.["rule"])} in ${plain(data?.["file"])}, merged in pull request ${plain(data?.["pr"])} at ${this.time(time)}`),
      "Nothing was merged.",
    );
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
    return [...list([...this.restarts(), ...repairs, ...cleared], "No interruptions."), "", ending];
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
    const { number, of, step } = resumed.data ?? {};
    return `${stopped}, picked up at ${this.time(resumed.time)} from step ${plain(number)} of ${plain(of)} (${plain(step)})`;
  }

  private spend(): string[] {
    const runs = this.named("step.done").filter(({ data }) => data?.["step"] === "fix" && typeof data["tokens"] === "number");
    const tokens = runs.reduce((sum, { data }) => sum + Number(data?.["tokens"]), 0);
    const limits = this.named("crew.start").at(-1)?.data;
    return [
      `- Fixer runs that finished: ${runs.length}, limit ${plain(limits?.["max_fixer_runs"])}`,
      `- Tokens they reported: ${tokens}`,
      `- Job limit: ${plain(limits?.["max_jobs"])}`,
    ];
  }

  private sonar(): string[] {
    // Every round reads a count before its jobs. The night's "before" is the first one.
    const count = (when: string): string => {
      const lines = this.named("sonar.count").filter(({ data }) => data?.["when"] === when);
      const open = (when === "before" ? lines[0] : lines.at(-1))?.data?.["open"];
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
