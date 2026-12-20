import type { LogLine } from "../../src/runlog/chain.js";
import { CONTINUED_RUN } from "../../src/report/night-story.js";

/** Builds the lines of one night, in time order, from minutes after its start. */
export class NightLog {
  readonly lines: LogLine[] = [];

  constructor(
    readonly runId: string,
    /** The UTC start, such as 2026-12-15T21:00:00.000Z. */
    readonly start: string,
  ) {}

  at(minutes: number): string {
    return new Date(Date.parse(this.start) + minutes * 60_000).toISOString();
  }

  add(minutes: number, agent: string, event: string, result: string, data: LogLine["data"] = {}, job: string | null = null, critical = false): this {
    this.lines.push({ time: this.at(minutes), mono_ms: 0, run_id: this.runId, job_id: job, agent, event, result, data, prev_hash: "", ...(critical ? { critical: true } : {}) });
    return this;
  }

  state(minutes: number, agent: string, job: string, where: Where, state: string, extra: LogLine["data"] = {}, critical = false): this {
    const label = extra?.["park"] === undefined ? state : `${state}(${String(extra["park"])})`;
    return this.add(minutes, agent, "job.state", label, { file: where.file, rule: where.rule, issue: where.issue ?? "AZ-1", severity: where.severity ?? "MAJOR", state, ...extra }, job, critical);
  }

  step(minutes: number, agent: string, job: string, step: string, result: string, data: LogLine["data"] = {}): this {
    return this.add(minutes, agent, "step.done", `${step}: ${result}`, { step, ...data }, job);
  }

  /** Scout, planner, lease, one candidate through every role, then how it ends. Takes 30 minutes from `from`. */
  job(from: number, job: string, where: Where, end: JobEnd): this {
    this.state(from, "scout", job, where, "DISCOVERED");
    this.state(from + 1, "planner", job, where, "PLANNED");
    this.state(from + 2, "supervisor", job, where, "LEASED", { from: "PLANNED" });
    this.step(from + 3, "supervisor", job, "begin_attempt", "passed", { candidate: 1, candidates: 2 });
    this.step(from + 5, "fixer", job, "fix", "passed", { runs: 1, tokens: 1000, usd_micros: 100_000 });
    this.step(from + 10, "verifier", job, "verify", "passed");
    this.step(from + 12, "breaker", job, "break", "passed", { behaviour: "held" });
    const refused = end.refusals ?? 0;
    for (let index = 0; index < refused; index += 1) this.step(from + 14 + index, "reviewer", job, "review", "failed: the Reviewer refused");
    if (end.kind === "merged") {
      this.step(from + 18, "reviewer", job, "review", "passed");
      this.step(from + 20, "supervisor", job, "decide", "passed", { candidate: 1 });
      this.step(from + 22, "verifier", job, "gate", "passed", { sha: "0123456789abcdef0123456789abcdef01234567" });
      this.step(from + 25, "supervisor", job, "merge", "passed", { merged_sha: "0123456789abcdef0123456789abcdef01234567" });
      return this.state(from + 26, "supervisor", job, where, "MERGED", { pr: end.pr ?? 1 });
    }
    if (end.kind === "held") return this.state(from + 26, "supervisor", job, where, "HELD_FOR_PERSON", { held: "policy", kind: "library", pr: end.pr ?? 1 });
    this.step(from + 20, "supervisor", job, "decide", "passed", { candidate: 1, candidate_failed: "the Fixer ended with exit code 1" });
    return this.state(from + 26, "supervisor", job, where, "PARKED", { park: end.park ?? "attempts_exhausted", note: "parked" }, end.critical === true);
  }
}

export interface Where {
  readonly rule: string;
  readonly file: string;
  readonly issue?: string;
  readonly severity?: string;
}

export interface JobEnd {
  readonly kind: "merged" | "held" | "parked";
  readonly pr?: number;
  readonly park?: string;
  readonly refusals?: number;
  readonly critical?: boolean;
}

export const S1481 = (file: string): Where => ({ rule: "python:S1481", file });

/** A clean night: three merges of one rule, SonarQube 30 before and 27 after. */
export function cleanNight(runId = "run-clean", start = "2026-12-15T21:00:00.000Z"): LogLine[] {
  const night = new NightLog(runId, start);
  night.add(0, "supervisor", "crew.start", "new run");
  night.add(1, "scout", "sonar.count", "30 open", { when: "before", open: 30, round: 1 });
  night.job(10, "A", S1481("arrow/a.py"), { kind: "merged", pr: 11 });
  night.job(60, "B", S1481("arrow/b.py"), { kind: "merged", pr: 12 });
  night.job(120, "C", S1481("arrow/c.py"), { kind: "merged", pr: 13 });
  night.add(470, "scout", "sonar.count", "27 open", { when: "after", open: 27 });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night.lines;
}

/** A rough night: two parks of one rule in one file, a rule the Reviewer refused twice, a held pull request, a long outage. */
export function roughNight(runId = "run-rough", start = "2026-12-16T21:00:00.000Z"): LogLine[] {
  const night = new NightLog(runId, start);
  night.add(0, "supervisor", "crew.start", "new run");
  night.add(1, "scout", "sonar.count", "27 open", { when: "before", open: 27, round: 1 });
  night.job(10, "P1", { rule: "python:S125", file: "arrow/parser.py" }, { kind: "parked" });
  night.job(50, "P2", { rule: "python:S125", file: "arrow/parser.py" }, { kind: "parked" });
  night.job(90, "R", { rule: "python:S3776", file: "arrow/arrow.py" }, { kind: "parked", park: "review_undecided", refusals: 2 });
  night.add(130, "supervisor", "model.unavailable", "not reachable", { since: night.at(130) }, null, true);
  night.add(175, "supervisor", "model.reachable", "reachable", { since: night.at(130), until: night.at(175) });
  night.job(200, "H", S1481("arrow/h.py"), { kind: "held", pr: 21 });
  night.job(250, "M", S1481("arrow/m.py"), { kind: "merged", pr: 22 });
  night.add(470, "scout", "sonar.count", "26 open", { when: "after", open: 26 });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night.lines;
}

/**
 * A night whose model sign-in was lost for a while: candidate 1 of three jobs failed in a row (the first `failed` of them
 * with exit code 1), then candidate 2 of each merged. No stop line: the caller ends the night.
 */
export function signInNight(failed = 3, runId = "night-fd055c", start = "2026-12-18T22:30:00.000Z"): NightLog {
  const night = new NightLog(runId, start);
  night.add(0, "supervisor", "crew.start", "new run");
  const jobs = ["F1", "F2", "F3"];
  jobs.forEach((job, index) => {
    const at = 10 + index * 6;
    night.state(at, "supervisor", job, S1481(`arrow/f${index}.py`), "LEASED", { from: "PLANNED" });
    night.step(at + 1, "supervisor", job, "begin_attempt", "passed", { candidate: 1, candidates: 2 });
    const reason = index < failed ? { candidate_failed: "the Fixer ended with exit code 1" } : {};
    night.step(at + 2, "supervisor", job, "decide", "passed", { candidate: 1, ...reason });
  });
  jobs.forEach((job, index) => {
    const at = 60 + index * 20;
    night.step(at, "supervisor", job, "begin_attempt", "passed", { candidate: 2, candidates: 2 });
    night.step(at + 5, "fixer", job, "fix", "passed", { runs: 1 });
    night.step(at + 10, "supervisor", job, "decide", "passed", { candidate: 2 });
    night.step(at + 12, "supervisor", job, "merge", "passed");
    night.state(at + 13, "supervisor", job, S1481(`arrow/f${index}.py`), "MERGED", { pr: 60 + index });
  });
  return night;
}

/** A night with a crash in the middle of a job; the crew picks the job up again and merges it. */
export function restartNight(runId = "run-restart", start = "2026-12-17T21:00:00.000Z"): LogLine[] {
  const night = new NightLog(runId, start);
  const where = S1481("arrow/r.py");
  night.add(0, "supervisor", "crew.start", "new run");
  night.add(1, "scout", "sonar.count", "26 open", { when: "before", open: 26, round: 1 });
  night.state(10, "scout", "J", where, "DISCOVERED");
  night.state(11, "planner", "J", where, "PLANNED");
  night.state(12, "supervisor", "J", where, "LEASED", { from: "PLANNED" });
  night.step(13, "supervisor", "J", "begin_attempt", "passed", { candidate: 1, candidates: 2 });
  night.step(15, "fixer", "J", "fix", "passed", { runs: 1, tokens: 500 });
  night.add(40, "supervisor", "crew.start", CONTINUED_RUN, { stopped_at: night.at(30), crashed: true });
  night.add(41, "supervisor", "crew.resumed", "", { step: "fix", number: 4, of: 15 });
  night.step(45, "fixer", "J", "fix", "passed", { runs: 1, tokens: 500 });
  night.step(50, "verifier", "J", "verify", "passed");
  night.step(55, "reviewer", "J", "review", "passed");
  night.step(56, "supervisor", "J", "decide", "passed", { candidate: 1 });
  night.step(58, "supervisor", "J", "merge", "passed");
  night.state(59, "supervisor", "J", where, "MERGED", { pr: 31 });
  night.add(470, "scout", "sonar.count", "25 open", { when: "after", open: 25 });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night.lines;
}
