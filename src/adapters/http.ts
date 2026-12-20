import { MASKED, type Mask } from "../runlog/mask.js";
import type { Clock } from "../util/clock.js";
import { limitText } from "../util/limit-text.js";
import { CredentialError, NoAnswerError } from "./ask.js";

export type Query = Readonly<Record<string, string | number | boolean | undefined>>;

export interface HttpRequest {
  /** Only a GET or a HEAD is ever sent again: a POST, a PUT or a DELETE may have changed something already. */
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
  /** Starts with `/`. It is always read against the client's own origin. */
  readonly path: string;
  readonly query?: Query;
  readonly json?: unknown;
  /** Statuses besides 2xx that the caller reads itself, such as 404 for something that does not exist. */
  readonly accept?: readonly number[];
  /** Named in error texts instead of the path, when the path is itself a secret, as a webhook's is. */
  readonly label?: string;
  readonly timeoutMs?: number;
  /** False sends a GET or a HEAD once, with no retry, as a probe does. */
  readonly retry?: boolean;
  /** The longest time from the first try to the end of the last one, retries included. */
  readonly deadlineMs?: number;
}

/** One retry of a GET or a HEAD, for one line of the log. It names no query and no header. */
export interface HttpRetry {
  readonly service: string;
  readonly method: string;
  /** The path without its query, or the request's label. */
  readonly label: string;
  /** 1 for the first retry. */
  readonly retry: number;
  readonly of: number;
  readonly waitMs: number;
  /** The first line of the failure, masked. */
  readonly error: string;
}

/** Where the wait of a limited answer came from: a header, or GitHub's minute for a secondary limit that names none. */
export type LimitHeader = "retry-after" | "x-ratelimit-reset" | "none";

/** One wait for a rate limit, for one `http.limited` line. It names no query, no token and no header value. */
export interface HttpLimited {
  readonly service: string;
  readonly method: string;
  /** The path without its query, or the request's label. */
  readonly label: string;
  readonly status: number;
  readonly waitMs: number;
  readonly header: LimitHeader;
}

/**
 * Hands each retry on to the run log once the crew has opened it. Before that, a retry goes to stderr, which systemd
 * keeps in the journal.
 */
export class RetryRelay {
  private sink: ((retry: HttpRetry) => void) | undefined;
  private limitSink: ((limited: HttpLimited) => void) | undefined;

  readonly onRetry = (retry: HttpRetry): void => {
    if (this.sink !== undefined) this.sink(retry);
    else process.stderr.write(`${retryText(retry)}\n`);
  };

  readonly onLimited = (limited: HttpLimited): void => {
    if (this.limitSink !== undefined) this.limitSink(limited);
    else process.stderr.write(`${limitedText(limited)}\n`);
  };

  attach(sink: (retry: HttpRetry) => void, limitSink?: (limited: HttpLimited) => void): void {
    this.sink = sink;
    this.limitSink = limitSink;
  }
}

/** The crew's words for one wait for a rate limit. */
export const limitedText = ({ service, method, label, status, waitMs, header }: HttpLimited): string =>
  `${service}: ${method} ${label} answered ${status} for a rate limit, the crew waits ${Math.ceil(waitMs / 1_000)} s (${header === "none" ? "no header named a time" : `set by ${header}`})`;

/** The crew's words for one retry: the service, the method, the path and the masked error. */
export const retryText = ({ service, method, label, retry, of, waitMs, error }: HttpRetry): string =>
  `${service}: ${method} ${label} is tried again (${retry} of ${of}) in ${Math.ceil(waitMs / 1_000)} s after: ${error}`;

export interface HttpAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

export interface Credential {
  /** The setting that holds the token. Error texts name it, never its value. */
  readonly variable: string;
  readonly token: string;
}

export interface HttpClientOptions {
  /** A scheme and a host, such as `https://api.github.com`. No request leaves it. */
  readonly origin: string;
  /** Names the service in error texts. */
  readonly service: string;
  /** Sent only as `Authorization: Bearer`. Without one, a refusal is no answer and never a credential error. */
  readonly credential?: Credential;
  readonly headers?: Readonly<Record<string, string>>;
  readonly clock: Pick<Clock, "now" | "sleep">;
  /** The crew's stop signal. */
  readonly signal: AbortSignal;
  readonly mask: Mask;
  readonly timeoutMs?: number;
  /** The longest wait for a rate limit or `Retry-After`. A longer one is no answer. */
  readonly maxWaitMs?: number;
  readonly maxBodyBytes?: number;
  /** False returns a limited answer to the caller, which schedules its own retry. Slack's sender uses this. */
  readonly waitForLimits?: boolean;
  /** The cap of the pause before each retry of a GET or a HEAD. Each pause is a random part of its cap (full jitter). */
  readonly retryCapsMs?: readonly number[];
  /** A number from 0 up to 1. Tests pass a fixed one. */
  readonly random?: () => number;
  /** Called once before each retry, to write its line. */
  readonly onRetry?: (retry: HttpRetry) => void;
  /** Called once before each wait for a rate limit, to write its `http.limited` line. */
  readonly onLimited?: (limited: HttpLimited) => void;
  /** The deadline of a request that names none. */
  readonly deadlineMs?: number;
}

const SECOND = 1_000;
export const API_TIMEOUT_MS = 30 * SECOND;
/** Three retries at most, after pauses of up to 2 s, 8 s and 20 s. */
export const RETRY_CAPS_MS: readonly number[] = [2 * SECOND, 8 * SECOND, 20 * SECOND];
export const REQUEST_DEADLINE_MS = 2 * 60 * SECOND;
/** The methods without side effects. Nothing else is ever sent twice. */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
/** The answers of a gateway or a service that is down for a moment. */
const RETRY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
export const MAX_WAIT_MS = 5 * 60 * SECOND;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_WAITS = 3;
const ERROR_BODY_BYTES = 512;
/** GitHub asks for at least a minute after a secondary rate limit that names no time. */
const SECONDARY_LIMIT_WAIT_MS = 60 * SECOND;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isString = (value: unknown): value is string => typeof value === "string";

export const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

export const arrayOf =
  <T>(item: (value: unknown) => value is T) =>
  (value: unknown): value is T[] =>
    Array.isArray(value) && value.every(item);

const ERROR_TEXT_BYTES = 512;
const MAX_INNER_ERRORS = 4;

const firstLine = (text: string): string => text.split("\n", 1)[0] ?? "";

const codeOf = (error: Error): string => {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code) : "";
};

/** One error as `CODE message`, without the parts that are empty. */
function oneError(error: Error): string {
  return [codeOf(error), error.message.trim()].filter((part) => part !== "").join(" ");
}

/** The error itself, or for an `AggregateError` with no message of its own, each of its inner errors. */
function errorParts(error: Error): string {
  const own = oneError(error);
  if (!(error instanceof AggregateError)) return own;
  const inner = (error.errors as unknown[]).filter((item): item is Error => item instanceof Error);
  const named = inner.slice(0, MAX_INNER_ERRORS).map(oneError).filter((part) => part !== "");
  if (inner.length > MAX_INNER_ERRORS) named.push(`${inner.length - MAX_INNER_ERRORS} more`);
  return [own, named.join("; ")].filter((part) => part !== "").join(": ");
}

/**
 * Names the cause of a failed request: the message, the error code, and for a connection that failed on every
 * address (an `AggregateError`, often with an empty message) the code and message of each attempt. The caller masks it.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return limitText(String(error), ERROR_TEXT_BYTES);
  const parts = [errorParts(error)];
  if (error.cause instanceof Error) parts.push(errorParts(error.cause));
  const text = parts.filter((part) => part !== "").join(": ");
  return limitText(text === "" ? error.name : text, ERROR_TEXT_BYTES);
}

/**
 * The one way the crew talks to an outside service. Every request has a timeout and stops with the crew, never
 * leaves its origin, and turns anything it cannot read into `NoAnswerError`. A refused token is a `CredentialError`.
 * A GET or a HEAD that failed at the network level or with a 502, 503 or 504 is tried again, never past its deadline
 * and never after a stop. A failure at the network level or with a 5xx names the service as out (`outage`).
 */
export class HttpClient {
  readonly origin: string;
  private blockedUntil = 0;
  /** The status of the answer that used up the rate limit, for the `http.limited` line of the wait it causes. */
  private blockedStatus = 0;
  /** The failures that a GET or a HEAD may be tried again after. */
  private readonly retryable = new WeakSet<object>();

  constructor(private readonly options: HttpClientOptions) {
    const url = new URL(options.origin);
    if (url.origin !== options.origin.replace(/\/$/u, "")) throw new Error(`${options.service}: the origin must be a scheme and a host only.`);
    this.origin = url.origin;
  }

  /** Hides the token wherever a service echoed it, and every secret the crew knows. */
  mask(text: string): string {
    const { credential, mask } = this.options;
    const own = credential === undefined || credential.token === "" ? text : text.replaceAll(credential.token, MASKED);
    return mask(own);
  }

  async request(request: HttpRequest): Promise<HttpAnswer> {
    const method = request.method ?? "GET";
    const label = request.label ?? request.path;
    const { clock, signal, service } = this.options;
    const url = this.urlOf(request);
    const deadline = clock.now().getTime() + (request.deadlineMs ?? this.options.deadlineMs ?? REQUEST_DEADLINE_MS);
    const caps = request.retry === false || !SAFE_METHODS.has(method) ? [] : (this.options.retryCapsMs ?? RETRY_CAPS_MS);
    for (let retry = 0; ; retry += 1) {
      try {
        return await this.requestOnce(method, label, request, url, deadline);
      } catch (error) {
        const cap = caps[retry];
        if (cap === undefined || !(error instanceof NoAnswerError) || !this.retryable.has(error)) throw error;
        signal.throwIfAborted();
        const waitMs = Math.floor(Math.min(1, Math.max(0, (this.options.random ?? Math.random)())) * cap);
        // The pause and at least a second of the next try must end before the deadline.
        if (clock.now().getTime() + waitMs + SECOND > deadline) throw error;
        const text = firstLine(error.cause instanceof Error ? error.cause.message : error.message);
        this.options.onRetry?.({ service, method, label, retry: retry + 1, of: caps.length, waitMs, error: this.mask(text) });
        await clock.sleep(waitMs, signal);
        signal.throwIfAborted();
      }
    }
  }

  private async requestOnce(method: string, label: string, request: HttpRequest, first: URL, deadline: number): Promise<HttpAnswer> {
    let url = first;
    let redirects = 0;
    let waits = 0;
    for (;;) {
      await this.waitForReset(method, label);
      const answer = await this.send(method, url, request, label, deadline);
      if (REDIRECTS.has(answer.status)) {
        redirects += 1;
        url = this.redirectTarget(answer, url, method, label, redirects);
        continue;
      }
      const limit = this.pauseFor(answer);
      if (limit !== undefined) {
        waits += 1;
        const { ms: pause, header } = limit;
        const maxWaitMs = this.options.maxWaitMs ?? MAX_WAIT_MS;
        // Only a time a header named is a reset to wait for; GitHub's own minute is not.
        const until = header === "none" ? undefined : this.options.clock.now().getTime() + pause;
        if (pause > maxWaitMs) throw this.limitedOut(`${method} ${label} asked for a wait of ${Math.ceil(pause / SECOND)} s, longer than ${maxWaitMs / SECOND} s`, until);
        if (waits > MAX_WAITS) throw this.limitedOut(`${method} ${label} was still limited after ${MAX_WAITS} waits`, until);
        this.options.onLimited?.({ service: this.options.service, method, label, status: answer.status, waitMs: pause, header });
        await this.options.clock.sleep(pause, this.options.signal);
        continue;
      }
      this.noteRateLimit(answer);
      if ((answer.status >= 200 && answer.status < 300) || request.accept?.includes(answer.status) === true) return answer;
      const { credential } = this.options;
      if ((answer.status === 401 || answer.status === 403) && credential !== undefined) {
        throw new CredentialError({ variable: credential.variable, host: new URL(this.origin).host, method, path: label, status: answer.status });
      }
      const text = `${method} ${label} answered ${answer.status}: ${this.bodyText(answer.text)}`;
      if (answer.status >= 500) throw this.unreachable(text, RETRY_STATUSES.has(answer.status));
      throw this.noAnswer(text);
    }
  }

  /** Parses a JSON answer and checks its shape. Anything else is no answer, never a guess. */
  parse<T>(answer: HttpAnswer, isShape: (value: unknown) => value is T, what: string): T {
    let value: unknown;
    try {
      value = JSON.parse(answer.text);
    } catch {
      throw this.noAnswer(`the answer about ${what} is not JSON: ${this.bodyText(answer.text)}`);
    }
    if (!isShape(value)) throw this.noAnswer(`the answer about ${what} does not have the expected shape: ${this.bodyText(answer.text)}`);
    return value;
  }

  /** A GET whose answer must have the shape. A status in `accept` returns undefined. */
  async getJson<T>(request: HttpRequest, isShape: (value: unknown) => value is T, what: string): Promise<T | undefined> {
    const answer = await this.request(request);
    if (answer.status < 200 || answer.status >= 300) return undefined;
    return this.parse(answer, isShape, what);
  }

  noAnswer(text: string): NoAnswerError {
    return new NoAnswerError(this.options.service, "unexplained", new Error(this.mask(text)));
  }

  /** No answer at all: the network failed or the service answered 5xx. `retry` lets a GET or a HEAD try again. */
  private unreachable(text: string, retry: boolean): NoAnswerError {
    const error = new NoAnswerError(this.options.service, "unexplained", new Error(this.mask(text)), this.options.service);
    if (retry) this.retryable.add(error);
    return error;
  }

  /**
   * The service still limits the crew: an outage of it, with the reset time when a header named one. Never retried here,
   * never parked, and never counted toward the circuit: the crew waits for the reset, or probes when none was named.
   */
  private limitedOut(text: string, until: number | undefined): NoAnswerError {
    const { service } = this.options;
    return new NoAnswerError(service, "unexplained", new Error(this.mask(text)), service, { until });
  }

  private bodyText(text: string): string {
    return limitText(this.mask(text).replace(/\s+/gu, " ").trim(), ERROR_BODY_BYTES);
  }

  private urlOf({ path, query }: HttpRequest): URL {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error(`${this.options.service}: a request path must start with one /.`);
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new Error(`${this.options.service}: a request may not leave ${this.origin}.`);
    for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
    return url;
  }

  private headersFor(request: HttpRequest): Record<string, string> {
    const { credential, headers } = this.options;
    return {
      Accept: "application/json",
      "User-Agent": "night-crew",
      ...headers,
      ...(request.json === undefined ? {} : { "Content-Type": "application/json" }),
      ...(credential === undefined ? {} : { Authorization: `Bearer ${credential.token}` }),
    };
  }

  private async send(method: string, url: URL, request: HttpRequest, label: string, deadline: number): Promise<HttpAnswer> {
    const { signal, clock } = this.options;
    signal.throwIfAborted();
    const own = request.timeoutMs ?? this.options.timeoutMs ?? API_TIMEOUT_MS;
    const timeoutMs = Math.min(own, Math.max(SECOND, deadline - clock.now().getTime()));
    const timeout = AbortSignal.timeout(timeoutMs);
    const both = AbortSignal.any([timeout, signal]);
    try {
      const response = await fetch(url, {
        method,
        headers: this.headersFor(request),
        ...(request.json === undefined ? {} : { body: JSON.stringify(request.json) }),
        redirect: "manual",
        signal: both,
      });
      const text = await this.readBody(response, method, label);
      return { status: response.status, headers: response.headers, text };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof NoAnswerError) throw error;
      if (timeout.aborted) throw this.unreachable(`${method} ${label} took longer than ${timeoutMs} ms`, true);
      throw this.unreachable(`${method} ${label} failed: ${describeError(error)}`, true);
    }
  }

  private async readBody(response: Response, method: string, label: string): Promise<string> {
    if (response.body === null) return "";
    const limit = this.options.maxBodyBytes ?? MAX_BODY_BYTES;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw this.noAnswer(`${method} ${label} answered with more than ${limit} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
  }

  /** Follows a redirect only within the origin, only for a read, and only a few times. */
  private redirectTarget(answer: HttpAnswer, from: URL, method: string, label: string, count: number): URL {
    const location = answer.headers.get("location");
    if (location === null) throw this.noAnswer(`${method} ${label} answered ${answer.status} without a location`);
    let target: URL;
    try {
      target = new URL(location, from);
    } catch {
      throw this.noAnswer(`${method} ${label} answered ${answer.status} with a location that is not a URL`);
    }
    if (target.origin !== this.origin) throw this.noAnswer(`${method} ${label} was redirected to another host, and the redirect was refused`);
    if (method !== "GET") throw this.noAnswer(`${method} ${label} was redirected, and only a read may follow a redirect`);
    if (count > MAX_REDIRECTS) throw this.noAnswer(`${method} ${label} was redirected more than ${MAX_REDIRECTS} times`);
    return target;
  }

  /** How long a limited answer asks the crew to wait, or undefined when it is not a limit. */
  private pauseFor({ status, headers, text }: HttpAnswer): { readonly ms: number; readonly header: LimitHeader } | undefined {
    if (this.options.waitForLimits === false) return undefined;
    if (status !== 429 && status !== 403 && status !== 503) return undefined;
    const retryAfter = this.retryAfterMs(headers.get("retry-after"));
    if (retryAfter !== undefined) return { ms: retryAfter, header: "retry-after" };
    if (status === 503) return undefined;
    const reset = this.resetMs(headers);
    if (reset !== undefined) return { ms: reset, header: "x-ratelimit-reset" };
    // A secondary rate limit of GitHub can come without headers. It only ever makes the crew wait.
    return status === 429 || /rate limit/iu.test(text) ? { ms: SECONDARY_LIMIT_WAIT_MS, header: "none" } : undefined;
  }

  private retryAfterMs(value: string | null): number | undefined {
    if (value === null || value.trim() === "") return undefined;
    if (/^\d+$/u.test(value.trim())) return Number(value.trim()) * SECOND;
    const at = Date.parse(value);
    return Number.isNaN(at) ? undefined : Math.max(0, at - this.options.clock.now().getTime());
  }

  /** The wait until `x-ratelimit-reset`, when no request is left. */
  private resetMs(headers: Headers): number | undefined {
    if (headers.get("x-ratelimit-remaining") !== "0") return undefined;
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (!Number.isFinite(reset) || reset <= 0) return undefined;
    return Math.max(0, reset * SECOND - this.options.clock.now().getTime()) + SECOND;
  }

  private noteRateLimit({ status, headers }: HttpAnswer): void {
    const wait = this.resetMs(headers);
    if (wait === undefined) return;
    this.blockedUntil = this.options.clock.now().getTime() + wait;
    this.blockedStatus = status;
  }

  /** The last answer used up the rate limit, so the next request waits for its reset. */
  private async waitForReset(method: string, label: string): Promise<void> {
    const until = this.blockedUntil;
    const wait = until - this.options.clock.now().getTime();
    this.blockedUntil = 0;
    if (wait <= 0) return;
    const maxWaitMs = this.options.maxWaitMs ?? MAX_WAIT_MS;
    if (wait > maxWaitMs) throw this.limitedOut(`${method} ${label} has to wait ${Math.ceil(wait / SECOND)} s for the rate limit, longer than ${maxWaitMs / SECOND} s`, until);
    // The status is the one of the answer that used up the limit.
    this.options.onLimited?.({ service: this.options.service, method, label, status: this.blockedStatus, waitMs: wait, header: "x-ratelimit-reset" });
    await this.options.clock.sleep(wait, this.options.signal);
  }
}
