import { randomBytes } from "node:crypto";
import type { CrewLimits } from "../config/limits.js";
import type { EventFacts } from "../runlog/journal.js";
import type { Mask } from "../runlog/mask.js";
import { NIGHT_LIMITS } from "../store/night-counts.js";
import type { CrewEvent } from "../store/outbox.js";
import type { SlackMessageStore } from "../store/slack-messages.js";
import type { CrewStore } from "../store/store.js";
import type { Clock } from "../util/clock.js";
import { buildBlocks } from "./blocks.js";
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
const STOPS_TO_SEND = new Set(["crash_loop", "circuit_open", "fatal"]);

/** The Morning Report's first sections, the ones read at a glance. Slack cuts the rest to fit one section. */
export const reportHeadline = (report: string): string => report.split(/\n## 5\. /u, 1)[0]?.trim() ?? "";

/** The wait after a number of failed tries. */
export const backoffMs = (tries: number): number => BACKOFF_MS[Math.min(Math.max(tries, 1), BACKOFF_MS.length) - 1] ?? 15 * MINUTE;

const iso = (ms: number): string => new Date(ms).toISOString();

export const newSenderId = (who: string): string => `${who}:${process.pid}:${randomBytes(3).toString("hex")}`;

export interface MessageFacts {
  readonly kind: MessageKind;
  readonly key: string;
  readonly text: string;
}

/** Saves a masked Block Kit message in the outbox. Returns false when its key was saved too recently. */
export function enqueueMessage(
  store: SlackMessageStore,
  { kind, key, text }: MessageFacts,
  { runId, mask, at, dedupeMs = DEDUPE_MS }: { readonly runId: string; readonly mask: Mask; readonly at: Date; readonly dedupeMs?: number },
): boolean {
  const time = at.toISOString();
  const body = buildBlocks({ kind, text, runId, time }, mask);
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
      this.enqueue(message, message.kind === "crew_stop" ? ONCE : DEDUPE_MS);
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

  /** Saves the Morning Report's headline, then sends for at most `flushMs`. What is left goes out on the next start. */
  async finish(report: string | undefined): Promise<void> {
    this.quiet();
    if (report !== undefined) this.enqueue({ kind: "morning_report", key: `morning_report:${this.options.runId}:${this.options.clock.now().toISOString()}`, text: report }, DEDUPE_MS);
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
    const note = typeof line.data?.["note"] === "string" ? `: ${line.data["note"]}` : "";
    if (line.event === "invariant.broken") return { kind: "invariant_broken", key: `invariant_broken:${runId}:${line.result}`, text: line.result };
    if (line.event === "crew.stop" && STOPS_TO_SEND.has(line.result)) {
      return { kind: "crew_stop", key: `crew_stop:${runId}:${line.result}`, text: `The crew stopped: ${line.result}${note}` };
    }
    if (line.event !== "job.state" || line.jobId === undefined) return undefined;
    if (line.result === "UNKNOWN") return { kind: "invariant_broken", key: `invariant_broken:${line.jobId}:UNKNOWN`, text: `A job reached an unknown state${note}` };
    const state = line.data?.["state"];
    const severity = this.options.store.jobs.get(line.jobId)?.severity ?? "";
    if (!CRITICAL_SEVERITIES.has(severity)) return undefined;
    const about = `${severity} ${String(line.data?.["rule"] ?? "")} in ${String(line.data?.["file"] ?? "")}`;
    if (state === "SKIPPED") return { kind: "critical_over_limits", key: `critical_over_limits:${line.jobId}`, text: `${about} is over the limits${note}` };
    if (state === "PARKED" || state === "QUARANTINED") {
      return { kind: "critical_not_fixed", key: `critical_not_fixed:${line.jobId}:${state}`, text: `${about} was not fixed (${line.result})${note}` };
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
    this.enqueue({ kind: "summary", key: `summary:${this.options.runId}:${hour}`, text: this.summary() }, DEDUPE_MS);
    this.criticalLines = 0;
  }

  private summary(): string {
    const { store, runId, limits } = this.options;
    const since = store.runs.startedAt(runId);
    const states = Object.entries(store.rounds.runJobCounts(runId)).map(([state, jobs]) => `${state} ${jobs}`);
    const counts = Object.fromEntries(NIGHT_LIMITS.map((limit) => [limit, store.counts.count(limit, since)]));
    const usedUp = NIGHT_LIMITS.filter((limit) => (counts[limit] ?? 0) >= limits.perNight[limit]);
    return [
      `Round ${store.rounds.latest(runId)?.number ?? 0}.`,
      `Jobs: ${states.length === 0 ? "none" : states.join(", ")}.`,
      `Pull requests ${counts["pullRequests"] ?? 0}, merges ${counts["merges"] ?? 0}.`,
      `Limits used up: ${usedUp.length === 0 ? "none" : usedUp.join(", ")}.`,
      `Critical lines this hour: ${this.criticalLines}.`,
      `Slack backlog: ${store.slack.backlog()}, repeats held back: ${this.dropped}.`,
    ].join("\n");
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
