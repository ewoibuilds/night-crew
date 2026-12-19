import { randomBytes } from "node:crypto";
import { AUTONOMY, type AutonomyTable } from "../config/autonomy.js";
import type { CrewLimits } from "../config/limits.js";
import { isCriticalPark, PARK_REASONS, type ParkReason } from "../domain/states.js";
import { NEW_RUN } from "../report/morning-report.js";
import type { EventFacts } from "../runlog/journal.js";
import type { Mask } from "../runlog/mask.js";
import { NIGHT_LIMITS } from "../store/night-counts.js";
import type { CrewEvent } from "../store/outbox.js";
import type { SlackMessageStore } from "../store/slack-messages.js";
import type { CrewStore } from "../store/store.js";
import type { Clock } from "../util/clock.js";
import { sha256 } from "../util/hash.js";
import { buildBlocks, type SlackContent } from "./blocks.js";
import { criticalContent, modelReachableContent, modelUnavailableContent, nightStartContent, summaryContent, type SummaryFacts } from "./messages.js";
import { ACTIVE_ROUTES, ROUTES, routeOf, type MessageKind, type RouteName } from "./routes.js";
import { SlackWebhook, type SendResult, type SlackSettings } from "./slack.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
export const DEDUPE_MS = 30 * MINUTE;
export const CLAIM_MS = 2 * MINUTE;
export const PACE = { sends: 10, perMs: MINUTE } as const;
const BACKOFF_MS = [30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE] as const;
const NO_WEBHOOK_WAIT_MS = 15 * MINUTE;
const POLL_MS = SECOND;
const FLUSH_MS = 5 * SECOND;
const ONCE = Number.POSITIVE_INFINITY;

const CRITICAL_SEVERITIES = new Set(["BLOCKER", "CRITICAL"]);
const STOPS_TO_SEND = new Set(["crash_loop", "circuit_open", "fatal", "preflight_failed"]);
/** Kinds sent once for their key, however long ago the last one was. */
const SENT_ONCE: ReadonlySet<MessageKind> = new Set<MessageKind>(["crew_stop", "night_start", "main_gate_red", "model_unavailable", "model_reachable", "job_stalled"]);

const isParkReason = (value: string): value is ParkReason => (PARK_REASONS as readonly string[]).includes(value);

const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");

/** The wait after a number of failed tries. */
export const backoffMs = (tries: number): number => BACKOFF_MS[Math.min(Math.max(tries, 1), BACKOFF_MS.length) - 1] ?? 15 * MINUTE;

const iso = (ms: number): string => new Date(ms).toISOString();

export const newSenderId = (who: string): string => `${who}:${process.pid}:${randomBytes(3).toString("hex")}`;

/**
 * A start the preflight refused: its problems, one a line, already masked by the preflight and masked again here. A
 * restart with the same problems sends nothing new; other problems send a message of their own.
 */
function preflightFailedMessage(runId: string, line: CrewEvent, note: string | undefined): MessageFacts {
  const listed = text(line.data?.["problems"]).split("\n").filter((problem) => problem !== "");
  const problems = listed.length > 0 ? listed : [note ?? "no problem was named"];
  const count = `${problems.length} preflight problem${problems.length === 1 ? "" : "s"}`;
  const content = criticalContent("The night did not start: the preflight failed.", count, problems);
  return {
    kind: "crew_stop",
    key: `crew_stop:${runId}:preflight_failed:${sha256(problems.join("\n")).slice(0, 16)}`,
    content: { ...content, title: "Night Crew stopped: preflight_failed" },
  };
}

export interface MessageFacts {
  readonly kind: MessageKind;
  readonly key: string;
  readonly content: SlackContent;
}

/** Saves a masked Block Kit message in the outbox. Returns false when its key was saved too recently. */
export function enqueueMessage(
  store: SlackMessageStore,
  { kind, key, content }: MessageFacts,
  { runId, mask, at, dedupeMs = DEDUPE_MS }: { readonly runId: string; readonly mask: Mask; readonly at: Date; readonly dedupeMs?: number },
): boolean {
  const time = at.toISOString();
  const body = buildBlocks({ kind, content, runId, time }, mask);
  return store.enqueue({ runId, kind, route: routeOf(kind), key, body }, time, dedupeMs);
}

export function webhooksFor(settings: SlackSettings, options: { readonly mask: Mask; readonly clock: Pick<Clock, "now" | "sleep">; readonly signal: AbortSignal }): Map<RouteName, SlackWebhook> {
  const hooks = new Map<RouteName, SlackWebhook>();
  for (const route of ACTIVE_ROUTES) {
    const url = settings.webhooks[route];
    if (url === undefined || url === "") throw new Error(`${ROUTES[route].variable} is missing.`);
    hooks.set(route, new SlackWebhook(route, url, { ...options, ...(settings.timeoutMs === undefined ? {} : { timeoutMs: settings.timeoutMs }), ...(settings.allowPlainHttp === true ? { allowPlainHttp: true } : {}) }));
  }
  return hooks;
}

/** Claims due messages and sends them, at most `PACE.sends` a minute across processes. It never throws. */
export class OutboxSender {
  constructor(
    private readonly store: SlackMessageStore,
    private readonly webhooks: ReadonlyMap<RouteName, SlackWebhook>,
    private readonly clock: Pick<Clock, "now">,
    private readonly by: string,
    private readonly onResult: (result: SendResult) => void = () => undefined,
  ) {}

  /** Sends what is due now, or only the message with this key. Returns how many were sent. */
  async sendDue(key?: string): Promise<number> {
    let sent = 0;
    for (;;) {
      const now = this.clock.now().getTime();
      if (this.store.triesSince(iso(now - PACE.perMs)) >= PACE.sends) return sent;
      const message = this.store.claimNext(this.by, iso(now), CLAIM_MS, key);
      if (message === undefined) return sent;
      const webhook = this.webhooks.get(message.route as RouteName);
      if (webhook === undefined) {
        this.store.markFailed(message.id, this.by, iso(now + NO_WEBHOOK_WAIT_MS), `no webhook for the ${message.route} route`);
        continue;
      }
      const result = await webhook.send(message.body);
      const at = this.clock.now().getTime();
      if (result.ok) {
        this.store.markSent(message.id, this.by, iso(at));
        sent += 1;
      } else if (result.stopped === true) {
        this.store.release(message.id, this.by);
        return sent;
      } else {
        this.store.markFailed(message.id, this.by, iso(at + (result.retryAfterMs ?? backoffMs(message.tries + 1))), result.error);
      }
      this.onResult(result);
    }
  }
}

export interface NotifierOptions {
  readonly store: CrewStore;
  readonly mask: Mask;
  readonly clock: Pick<Clock, "now" | "sleep">;
  readonly runId: string;
  readonly limits: Pick<CrewLimits, "perNight">;
  readonly slack: SlackSettings & { readonly pollMs?: number; readonly flushMs?: number };
  /** The autonomy table the night runs with, for the message at its start. */
  readonly autonomy?: AutonomyTable;
}

/**
 * Turns log lines into Slack messages and sends them beside the crew. Job work never waits for it: a message is
 * saved first, and a failing Slack only makes the messages wait. Nothing here throws into the crew.
 */
export class Notifier {
  private readonly abort = new AbortController();
  private readonly sender: OutboxSender;
  private write: ((facts: EventFacts) => void) | undefined;
  private running: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private stopping = false;
  private failing = false;
  private hour: string | undefined;
  private criticalLines = 0;
  private dropped = 0;

  constructor(private readonly options: NotifierOptions) {
    const { store, clock, mask, slack } = options;
    const webhooks = webhooksFor(slack, { mask, clock, signal: this.abort.signal });
    this.sender = new OutboxSender(store.slack, webhooks, clock, newSenderId("crew"), (result) => this.noteResult(result));
  }

  /** The journal's listener. It sees every line before it reaches the log. */
  take(line: CrewEvent): void {
    try {
      if (line.critical === true) this.criticalLines += 1;
      const message = this.messageFor(line);
      if (message === undefined) return;
      this.enqueue(message, SENT_ONCE.has(message.kind) ? ONCE : DEDUPE_MS);
    } catch {
      // A message that cannot be saved is lost; the line itself is in the log and the Morning Report.
    }
  }

  /** Starts sending beside the crew. `write` records an outage of Slack in the log, once per outage. */
  start(write: (facts: EventFacts) => void): void {
    this.write = write;
    this.hour = this.hourNow();
    this.running = this.loop();
  }

  /** From now on nothing here writes to the log, so the stop's own lines stay last. */
  quiet(): void {
    this.write = undefined;
  }

  /** Saves the report's message, then sends for at most `flushMs`. What is left goes out on the next start. */
  async finish(report: SlackContent | undefined): Promise<void> {
    this.quiet();
    if (report !== undefined) this.enqueue({ kind: "morning_report", key: `morning_report:${this.options.runId}:${this.options.clock.now().toISOString()}`, content: report }, DEDUPE_MS);
    this.stopping = true;
    this.wake?.();
    const deadline = setTimeout(() => this.abort.abort(), this.options.slack.flushMs ?? FLUSH_MS);
    try {
      await this.running;
      await this.sender.sendDue().catch(() => 0);
    } finally {
      clearTimeout(deadline);
      this.abort.abort();
    }
  }

  private enqueue(message: MessageFacts, dedupeMs: number): void {
    const { store, runId, mask, clock } = this.options;
    if (!enqueueMessage(store.slack, message, { runId, mask, at: clock.now(), dedupeMs })) this.dropped += 1;
    this.wake?.();
  }

  private messageFor(line: CrewEvent): MessageFacts | undefined {
    const { runId } = this.options;
    const note = typeof line.data?.["note"] === "string" ? line.data["note"] : undefined;
    const notes = note === undefined ? [] : [note];
    if (line.event === "invariant.broken") {
      return { kind: "invariant_broken", key: `invariant_broken:${runId}:${line.result}`, content: criticalContent("An invariant is broken.", line.result, [line.result]) };
    }
    if (line.event === "crew.stop" && line.result === "preflight_failed") return preflightFailedMessage(runId, line, note);
    if (line.event === "crew.stop" && STOPS_TO_SEND.has(line.result)) {
      // The reason is one of the crew's own stop reasons, so it may stand in the lead.
      const content = criticalContent(`The crew stopped: ${line.result}.`, note?.split("\n", 1)[0] ?? line.result, notes);
      return { kind: "crew_stop", key: `crew_stop:${runId}:${line.result}`, content: { ...content, title: `Night Crew stopped: ${line.result}` } };
    }
    if (line.event === "crew.start" && line.result === NEW_RUN) {
      const gate = line.data?.["main_gate"];
      const main = typeof gate === "string" ? { gate, sha: text(line.data?.["main_gate_sha"]) || null, heldByCrew: line.data?.["held_by_crew"] === true } : undefined;
      const reachable = line.data?.["model_reachable"];
      const model = typeof reachable === "boolean" ? reachable : undefined;
      const content = nightStartContent(line.data?.["hold_merges"] === true, this.options.autonomy ?? AUTONOMY, main, model);
      return { kind: "night_start", key: `night_start:${runId}`, content };
    }
    // Both are built from the crew's own times and counts only; Tirion's message in the line is never read here.
    if (line.event === "model.unavailable") {
      const since = text(line.data?.["since"]);
      const minutes = Number(line.data?.["probe_minutes"]);
      const content = modelUnavailableContent(since, Number.isInteger(minutes) && minutes > 0 ? minutes : 10);
      return { kind: "model_unavailable", key: `model_unavailable:${runId}:${since}`, content };
    }
    if (line.event === "model.reachable") {
      const since = text(line.data?.["since"]);
      const content = modelReachableContent(since, text(line.data?.["until"]), Number(line.data?.["minutes"]) || 0);
      return { kind: "model_reachable", key: `model_reachable:${runId}:${since}`, content };
    }
    if (line.event === "job.stalled" && line.jobId !== undefined) {
      // The crew's own words and counts; the step is one of the crew's step names.
      const step = text(line.data?.["step"]);
      const about = `${text(line.data?.["rule"])} in ${text(line.data?.["file"])} at ${step}`;
      const detail = [`no change for ${text(line.data?.["minutes"])} min at ${step}`, "if it does not move, the crew restarts from the last checkpoint"];
      return { kind: "job_stalled", key: `job_stalled:${line.jobId}:${step}`, content: criticalContent("A job stopped moving.", about, detail) };
    }
    if (line.event === "merges.held_by_crew") {
      const sha = text(line.data?.["sha"]) || "an unknown commit";
      const merge = `pull request ${text(line.data?.["pr"])} merged as ${sha}`;
      const problems = text(line.data?.["problems"]).split("; ").filter((problem) => problem !== "");
      const detail = [merge, `main's gate: ${text(line.data?.["status"])}`, ...problems];
      const content = criticalContent("Main's quality gate is red after a merge, so the crew turned merges off.", merge, detail, notes);
      return { kind: "main_gate_red", key: `main_gate_red:${sha}`, content };
    }
    if (line.event !== "job.state" || line.jobId === undefined) return undefined;
    if (line.result === "UNKNOWN") {
      return { kind: "invariant_broken", key: `invariant_broken:${line.jobId}:UNKNOWN`, content: criticalContent("A job reached an unknown state.", line.jobId, notes) };
    }
    const state = line.data?.["state"];
    const severity = this.options.store.jobs.get(line.jobId)?.severity ?? "";
    const where = `${String(line.data?.["rule"] ?? "")} in ${String(line.data?.["file"] ?? "")}`;
    const park = text(line.data?.["park"]);
    // A critical park is critical whatever the issue's severity. The reason is one of the crew's own, so it may lead.
    const criticalPark = (state === "PARKED" && isParkReason(park) && isCriticalPark(park)) || state === "QUARANTINED";
    if (criticalPark && !CRITICAL_SEVERITIES.has(severity)) {
      const why = state === "QUARANTINED" ? "quarantined" : park;
      const content = criticalContent(`A job was stopped: ${why}.`, `${severity} ${where}`, [`${severity} ${where} was not fixed (${line.result})`, ...notes]);
      return { kind: "critical_not_fixed", key: `critical_not_fixed:${line.jobId}:${String(state)}`, content };
    }
    // Only BLOCKER or CRITICAL get here, so the severity may stand in the lead.
    if (!CRITICAL_SEVERITIES.has(severity)) return undefined;
    const about = `${severity} ${where}`;
    if (state === "SKIPPED") {
      const content = criticalContent(`A ${severity} issue is over the limits.`, about, [`${about} is over the limits`, ...notes]);
      return { kind: "critical_over_limits", key: `critical_over_limits:${line.jobId}`, content };
    }
    if (state === "PARKED" || state === "QUARANTINED") {
      const content = criticalContent(`A ${severity} issue was not fixed.`, about, [`${about} was not fixed (${line.result})`, ...notes]);
      return { kind: "critical_not_fixed", key: `critical_not_fixed:${line.jobId}:${state}`, content };
    }
    return undefined;
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      try {
        this.tick();
        await this.sender.sendDue();
      } catch {
        // The next pass tries again.
      }
      if (!this.stopping) await this.pause();
    }
  }

  private pause(): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, this.options.slack.pollMs ?? POLL_MS);
      timer.unref();
      this.wake = done;
    });
  }

  private hourNow(): string {
    return this.options.clock.now().toISOString().slice(0, 13);
  }

  /** At each new hour of the crew's clock, one summary of the hour before. */
  private tick(): void {
    const hour = this.hourNow();
    if (hour === this.hour) return;
    this.hour = hour;
    this.enqueue({ kind: "summary", key: `summary:${this.options.runId}:${hour}`, content: summaryContent(this.summary()) }, DEDUPE_MS);
    this.criticalLines = 0;
  }

  private summary(): SummaryFacts {
    const { store, runId, limits } = this.options;
    const since = store.runs.startedAt(runId);
    const counts = Object.fromEntries(NIGHT_LIMITS.map((limit) => [limit, store.counts.count(limit, since)]));
    return {
      round: store.rounds.latest(runId)?.number ?? 0,
      jobs: store.rounds.runJobCounts(runId),
      pullRequests: counts["pullRequests"] ?? 0,
      merges: counts["merges"] ?? 0,
      usedUp: NIGHT_LIMITS.filter((limit) => (counts[limit] ?? 0) >= limits.perNight[limit]),
      criticalLines: this.criticalLines,
      backlog: store.slack.backlog(),
      heldBack: this.dropped,
      mergesHeld: store.rounds.mergesHeld(runId),
    };
  }

  private noteResult(result: SendResult): void {
    try {
      if (!result.ok && !this.failing) {
        this.failing = true;
        this.write?.({ agent: "supervisor", event: "slack.failing", result: result.error });
      } else if (result.ok && this.failing) {
        this.failing = false;
        this.write?.({ agent: "supervisor", event: "slack.recovered", result: "sending again" });
      }
    } catch {
      // The log is closing; the outage is still in the outbox's last_error.
    }
  }
}
