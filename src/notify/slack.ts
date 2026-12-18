import { HttpClient } from "../adapters/http.js";
import type { Mask } from "../runlog/mask.js";
import type { Clock } from "../util/clock.js";
import { ROUTES, type RouteName } from "./routes.js";

export const SLACK_ORIGIN = "https://hooks.slack.com";
export const SLACK_TIMEOUT_MS = 10_000;

export type Webhooks = Partial<Readonly<Record<RouteName, string>>>;

export interface SlackSettings {
  readonly webhooks: Webhooks;
  /** Tests only: a webhook on 127.0.0.1 over plain HTTP. */
  readonly allowPlainHttp?: boolean;
  readonly timeoutMs?: number;
}

export type SendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string; readonly retryAfterMs?: number; readonly stopped?: boolean };

/** Why a webhook cannot be used, without its value. */
export function webhookProblem(url: string, allowPlainHttp = false): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "is not a URL";
  }
  const local = allowPlainHttp && parsed.protocol === "http:" && parsed.hostname === "127.0.0.1";
  if (!local && parsed.origin !== SLACK_ORIGIN) return `is not on ${SLACK_ORIGIN}`;
  if (!local && !parsed.pathname.startsWith("/services/")) return "is not an incoming webhook";
  if (parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") return "has more than a path";
  return undefined;
}

/** One incoming webhook. A send never throws: it says whether Slack took the message and when to try again. */
export class SlackWebhook {
  private readonly http: HttpClient;
  private readonly path: string;
  private readonly signal: AbortSignal;

  constructor(
    readonly route: RouteName,
    url: string,
    options: { readonly mask: Mask; readonly clock: Pick<Clock, "now" | "sleep">; readonly signal: AbortSignal; readonly timeoutMs?: number; readonly allowPlainHttp?: boolean },
  ) {
    const problem = webhookProblem(url, options.allowPlainHttp);
    if (problem !== undefined) throw new Error(`${ROUTES[route].variable} ${problem}.`);
    const parsed = new URL(url);
    this.path = parsed.pathname;
    this.signal = options.signal;
    // No credential: a refused webhook is a failing send, never a stop of the crew.
    this.http = new HttpClient({
      origin: parsed.origin,
      service: "Slack",
      clock: options.clock,
      signal: options.signal,
      mask: (text) => options.mask(text.replaceAll(url, "[masked]").replaceAll(this.path, "[masked]")),
      timeoutMs: options.timeoutMs ?? SLACK_TIMEOUT_MS,
      maxBodyBytes: 64 * 1024,
      waitForLimits: false,
    });
  }

  async send(body: string): Promise<SendResult> {
    try {
      this.signal.throwIfAborted();
      const answer = await this.http.request({ method: "POST", path: this.path, json: JSON.parse(body) as unknown, accept: [429], label: `the ${this.route} webhook` });
      if (answer.status === 429) {
        const seconds = Number(answer.headers.get("retry-after"));
        return { ok: false, error: "Slack asked to slow down (429)", ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1_000 } : {}) };
      }
      return { ok: true };
    } catch (error) {
      const stopped = this.signal.aborted;
      return { ok: false, error: this.http.mask(error instanceof Error ? `${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ""}` : String(error)), ...(stopped ? { stopped } : {}) };
    }
  }
}
