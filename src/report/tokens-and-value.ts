import type { LogLine } from "../runlog/chain.js";
import { countOf, percent, plain, plural, type ValueText } from "./plain.js";

type Role = "Planner" | "Fixer" | "Reviewer";

const ROLE_OF_STEP: Readonly<Record<string, Role>> = { fix: "Fixer", review: "Reviewer" };

const OUTCOMES = ["merged", "held", "parked", "superseded", "quarantined", "still open"] as const;

type Outcome = (typeof OUTCOMES)[number];

const NOT_WASTED: ReadonlySet<Outcome> = new Set(["merged", "held"]);

const OUTCOME_OF_STATE: Readonly<Record<string, Outcome>> = {
  MERGED: "merged",
  HELD_FOR_PERSON: "held",
  PARKED: "parked",
  SUPERSEDED: "superseded",
  QUARANTINED: "quarantined",
};

/** What one step that ran a model wrote about its tokens. */
interface Spent {
  readonly job: string;
  readonly role: Role;
  readonly tokens: number;
  readonly runs: number;
  readonly missing: number;
  /** Tirion's cost estimate at API prices, summed over the runs that reported one. */
  readonly usdMicros: number;
  readonly runsWithUsd: number;
  readonly line: LogLine;
}

interface Totals {
  readonly tokens: number;
  readonly runs: number;
  readonly missing: number;
  readonly usdMicros: number;
  readonly runsWithUsd: number;
}

const totalOf = (spent: readonly Spent[]): Totals => ({
  tokens: spent.reduce((sum, { tokens }) => sum + tokens, 0),
  runs: spent.reduce((sum, { runs }) => sum + runs, 0),
  missing: spent.reduce((sum, { missing }) => sum + missing, 0),
  usdMicros: spent.reduce((sum, { usdMicros }) => sum + usdMicros, 0),
  runsWithUsd: spent.reduce((sum, { runsWithUsd }) => sum + runsWithUsd, 0),
});

/** " of the runs with a token count (2 of 3 runs)" when some runs reported no count, else nothing. */
const countedWords = ({ runs, missing }: Totals): string => (missing > 0 ? ` of the runs with a token count (${Math.max(0, runs - missing)} of ${runs} runs)` : "");

const NOT_RECORDED = "not recorded";

/** Runs ran, and none of them recorded a token count: the figure is unknown, not 0. */
const unrecorded = ({ runs, missing }: Totals): boolean => runs > 0 && missing >= runs;

const tokenWords = (total: Totals): string => (unrecorded(total) ? `tokens ${NOT_RECORDED}` : `${total.tokens} tokens`);

/** A line written before the estimate was logged has none for any of its runs. */
function runsWithUsdOf(data: NonNullable<LogLine["data"]>, runs: number): number {
  if (typeof data["usd_micros"] !== "number") return 0;
  return Math.max(0, runs - countOf(data["runs_without_usd"]));
}

export interface SpendFacts {
  readonly tokens: number;
  /** Model runs of the Planner, the Fixer and the Reviewer. */
  readonly runs: number;
  readonly runsWithoutTokens: number;
  /** Tirion's estimate at API prices, over `runsWithUsd` runs only. */
  readonly usdMicros: number;
  readonly runsWithUsd: number;
  /** Jobs whose last state is MERGED. */
  readonly merged: number;
}

/** Every number comes from the log, and a run without a count is named, never guessed. */
export class TokensAndValue {
  private readonly spent: readonly Spent[];
  private readonly lastState = new Map<string, LogLine>();
  private readonly limits: Readonly<Record<string, unknown>>;

  constructor(
    private readonly events: readonly LogLine[],
    private readonly v: ValueText = plain,
  ) {
    // The Planner's ranking runs once per round, for no job: its `planner.rank` lines carry the same figures.
    const plannerLines = this.named("planner.rank").filter(({ data }) => typeof data?.["runs"] === "number" && data["runs"] > 0);
    const ran = [...plannerLines, ...this.named("step.done")];
    this.spent = ran.flatMap((line) => {
      const role = line.event === "planner.rank" ? "Planner" : ROLE_OF_STEP[String(line.data?.["step"])];
      if (role === undefined || typeof line.data?.["runs"] !== "number") return [];
      const { tokens, runs, runs_without_tokens: missing, usd_micros: usdMicros } = line.data;
      const runsWithUsd = runsWithUsdOf(line.data, countOf(runs));
      return [
        {
          job: String(line.job_id),
          role,
          tokens: countOf(tokens),
          runs: countOf(runs),
          missing: countOf(missing),
          usdMicros: runsWithUsd === 0 ? 0 : countOf(usdMicros),
          runsWithUsd,
          line,
        },
      ];
    });
    for (const line of this.named("job.state")) if (line.job_id !== null) this.lastState.set(line.job_id, line);
    this.limits = this.named("crew.start").at(-1)?.data ?? {};
  }

  lines(): string[] {
    const total = totalOf(this.spent);
    return [
      `- Verdict: ${this.verdict(total)}`,
      // The Planner's line shows only on a night its model ran.
      ...(["Planner", "Fixer", "Reviewer"] as const)
        .filter((role) => role !== "Planner" || this.spent.some((item) => item.role === role))
        .map((role) => this.roleLine(role, totalOf(this.spent.filter((item) => item.role === role)))),
      this.roleLine("Total", total),
      `- Limits used: ${this.limitsUsed()}`,
      `- Tokens per job outcome: ${this.perOutcome()}`,
      `- Tokens per merged fix: ${this.perMergedFix(total)}`,
      `- SonarQube issues removed per 100,000 tokens: ${this.removedPerTokens(total)}`,
      `- Tokens on jobs that did not merge: ${unrecorded(total) ? NOT_RECORDED : total.tokens === 0 ? "none were counted" : `${percent(this.wastedTokens() / total.tokens)}${countedWords(total)}${this.heldNote()}`}`,
      `- Costliest park reasons: ${this.costliestParks().join("; ") || "none"}`,
      ...this.withoutCount(total),
    ];
  }

  /** The night's figures as numbers, for tiles and charts. Nothing is guessed: runs without a figure are counted apart. */
  spend(): SpendFacts {
    const { tokens, runs, missing, usdMicros, runsWithUsd } = totalOf(this.spent);
    return { tokens, runs, runsWithoutTokens: missing, usdMicros, runsWithUsd, merged: this.merged() };
  }

  /** The night's estimate at API prices, or `not recorded` when no run recorded one, never a 0 for a missing figure. */
  cost(): string {
    const { usdMicros, runs, runsWithUsd } = totalOf(this.spent);
    if (runsWithUsd === 0) return NOT_RECORDED;
    const part = runsWithUsd < runs ? ` for ${runsWithUsd} of ${runs} runs` : "";
    return `$${(usdMicros / 1_000_000).toFixed(2)} at API prices${part}`;
  }

  /** The estimate per merged fix, or why there is none. A partial estimate says over how many runs it is. */
  costPerMergedFix(): string {
    const { usdMicros, runs, runsWithUsd } = totalOf(this.spent);
    const merged = this.merged();
    if (merged === 0) return "no fix merged";
    if (runsWithUsd === 0) return "not recorded";
    const part = runsWithUsd < runs ? ` for ${runsWithUsd} of ${runs} runs` : "";
    return `$${(usdMicros / 1_000_000 / merged).toFixed(2)} at API prices${part}`;
  }

  private named(event: string): LogLine[] {
    return this.events.filter((line) => line.event === event);
  }

  /**
   * The estimate is labelled "at API prices": a subscription can cover the runs, so it is not money spent. When only
   * some runs reported one, the line says how many, so a partial sum never reads as the whole.
   */
  private roleLine(name: string, { tokens, runs, missing, usdMicros, runsWithUsd }: Totals): string {
    const count = `- ${name}: ${tokenWords({ tokens, runs, missing, usdMicros, runsWithUsd })} in ${plural(runs, "run")}`;
    if (runsWithUsd === 0) return count;
    const part = runsWithUsd < runs ? ` for ${runsWithUsd} of ${runs} runs` : "";
    return `${count}, estimated $${(usdMicros / 1_000_000).toFixed(2)} at API prices${part}`;
  }

  /** Spend on jobs. The Planner's ranking is for a whole round, so it is no job's outcome and never wasted on one. */
  private jobSpent(): Spent[] {
    return this.spent.filter(({ role }) => role !== "Planner");
  }

  private outcomeOf(job: string): Outcome {
    return OUTCOME_OF_STATE[String(this.lastState.get(job)?.data?.["state"])] ?? "still open";
  }

  private jobsStarted(): number {
    const leased = this.named("job.state").filter(({ data }) => data?.["state"] === "LEASED" && data["from"] === "PLANNED");
    return new Set(leased.map(({ job_id: job }) => job)).size;
  }

  private merged(): number {
    return [...this.lastState.keys()].filter((job) => this.outcomeOf(job) === "merged").length;
  }

  private limitsUsed(): string {
    const intents = (kind: string): number => this.named("intent.written").filter(({ result }) => result === kind).length;
    const fixerRuns = this.spent.filter(({ role }) => role === "Fixer").length;
    const used: [string, number, string][] = [
      ["jobs", this.jobsStarted(), "max_jobs"],
      ["Fixer runs", fixerRuns, "max_fixer_runs"],
      ["pull requests", intents("open_pr"), "max_pull_requests"],
      ["merges", intents("merge"), "max_merges"],
    ];
    return used.map(([name, count, limit]) => `${name} ${count} of ${this.v(this.limits[limit])}`).join(", ");
  }

  private perOutcome(): string {
    return OUTCOMES.map((outcome) => {
      const jobs = new Set(this.jobSpent().filter(({ job }) => this.outcomeOf(job) === outcome).map(({ job }) => job));
      const spent = totalOf(this.jobSpent().filter(({ job }) => jobs.has(job)));
      return `${outcome} ${unrecorded(spent) ? NOT_RECORDED : spent.tokens} (${plural(jobs.size, "job")})`;
    }).join(", ");
  }

  private perMergedFix(total: Totals): string {
    const { tokens } = total;
    const merged = this.merged();
    if (merged > 0 && unrecorded(total)) return NOT_RECORDED;
    return merged === 0 ? "no fix merged" : `${Math.round(tokens / merged)} (${tokens} tokens over ${plural(merged, "merged fix", "merged fixes")})`;
  }

  /** Before is the count of round 1. After is the reading after the window closed, or else the latest round's count. */
  private removedPerTokens({ tokens }: Totals): string {
    const counts = this.named("sonar.count");
    const before = counts.find(({ data }) => data?.["when"] === "before" && (data["round"] ?? 1) === 1)?.data?.["open"];
    const after = counts.findLast(({ data }) => data?.["when"] === "after" && typeof data["open"] === "number");
    const latest = counts.findLast(({ data }) => data?.["when"] === "before" && typeof data["open"] === "number");
    const end = after ?? latest;
    const open = end?.data?.["open"];
    if (typeof before !== "number" || typeof open !== "number") return "not known, SonarQube was not read before and after";
    const source = after === undefined ? `the count of round ${this.v(end?.data?.["round"] ?? 1)}, as there is no reading after the night` : "the reading after the window closed";
    const removed = before - open;
    const rate = tokens === 0 ? "no tokens were counted" : ((removed * 100_000) / tokens).toFixed(1);
    return `${rate}, from ${before} open issues in round 1 to ${open} in ${source}`;
  }

  /** A job held for a person did its work: its pull request waits for a decision, so its tokens are not wasted. */
  private wastedTokens(): number {
    return totalOf(this.jobSpent().filter(({ job }) => !NOT_WASTED.has(this.outcomeOf(job)))).tokens;
  }

  private heldNote(): string {
    const held = [...this.lastState.keys()].some((job) => this.outcomeOf(job) === "held");
    return held ? ", not counting jobs held for a person" : "";
  }

  private costliestParks(): string[] {
    const byReason = new Map<string, { tokens: number; jobs: Set<string> }>();
    for (const { job, tokens } of this.jobSpent().filter(({ job }) => this.outcomeOf(job) === "parked")) {
      const reason = String(this.lastState.get(job)?.data?.["park"] ?? "unknown");
      const entry = byReason.get(reason) ?? { tokens: 0, jobs: new Set<string>() };
      entry.tokens += tokens;
      entry.jobs.add(job);
      byReason.set(reason, entry);
    }
    return [...byReason]
      .sort(([a, x], [b, y]) => y.tokens - x.tokens || a.localeCompare(b, "en"))
      .slice(0, 3)
      .map(([reason, { tokens, jobs }]) => `${this.v(reason)} ${tokens} tokens (${plural(jobs.size, "job")})`);
  }

  private verdict(total: Totals): string {
    const merged = this.merged();
    const max = this.limits["max_wasted_share"];
    const wasted = total.tokens === 0 ? 0 : this.wastedTokens() / total.tokens;
    if (this.jobsStarted() === 0 && this.spent.length === 0) return "Not worth it yet: no job started.";
    if (merged === 0) return "Not worth it yet: no fix merged.";
    if (typeof max !== "number") return "Not worth it yet: the log does not hold the rule for tokens on jobs that did not merge.";
    const counted = total.runs - total.missing;
    if (total.runs > 0 && counted <= 0) return `Not known: ${plural(merged, "fix", "fixes")} merged, but no run reported a token count.`;
    const share = `${percent(wasted)} of the tokens${countedWords(total)} went to jobs that did not merge${this.heldNote()}`;
    // "Worth it" rests on every run's count; with some runs missing one, the verdict says what it rests on.
    const worth = total.missing > 0 ? `Looks worth it from ${counted} of ${total.runs} runs with a token count` : "Worth it";
    if (wasted <= max) return `${worth}: ${plural(merged, "fix", "fixes")} merged, and ${share} (at most ${percent(max)}).`;
    const [costliest] = this.costliestParks();
    const cause = costliest === undefined ? "" : `, the costliest park reason was ${costliest}`;
    return `Not worth it yet: ${share} (more than ${percent(max)})${cause}.`;
  }

  /** Each run that reported no count, by role, rule, file and attempt. */
  private withoutCount(total: Totals): string[] {
    if (total.missing === 0) return ["- Runs without a token count: none"];
    const named = this.spent
      .filter(({ missing }) => missing > 0)
      .map(({ role, missing, line: { data } }) => {
        if (role === "Planner") return `  - Planner, round ${this.v(data?.["round"])}: ${plural(missing, "run")}`;
        const attempt = data?.["attempt"] === undefined ? "" : `, attempt ${this.v(data["attempt"])}`;
        return `  - ${role}, ${this.v(data?.["rule"])} in ${this.v(data?.["file"])}${attempt}: ${plural(missing, "run")}`;
      });
    return [`- Runs without a token count: ${total.missing}, and their tokens are not guessed`, ...named];
  }
}
