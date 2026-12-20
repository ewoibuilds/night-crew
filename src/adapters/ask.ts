import type { ParkReason } from "../domain/states.js";
import { FatalError } from "../domain/stop-reasons.js";
import type { Clock } from "../util/clock.js";
import { GitError, type PullRequest } from "./types.js";

/** An outside service gave no usable answer. That is unknown, and never read as a no. */
export class NoAnswerError extends Error {
  override readonly name = "NoAnswerError";
  /**
   * The service that gave no answer at all, at the network level or with a 5xx, so an outage of it may have begun.
   * Undefined when it answered, with a refusal or an answer the crew could not use. A cause that names one passes it on.
   */
  readonly outage: string | undefined;
  /**
   * Set when the service limited the crew's requests and still did after the waits: an outage that is never parked and
   * never counts toward the circuit. `until` is the time in ms its headers named for the reset, when they named one.
   */
  readonly limited: { readonly until: number | undefined } | undefined;

  constructor(
    readonly what: string,
    readonly park: ParkReason,
    cause: unknown,
    outage?: string,
    limited?: { readonly until: number | undefined },
  ) {
    super(`No usable answer about ${what}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.outage = outage ?? (cause instanceof NoAnswerError ? cause.outage : undefined);
    this.limited = limited ?? (cause instanceof NoAnswerError ? cause.limited : undefined);
  }
}

/**
 * A service refused the crew's credential (401, or a 403 that is not a rate limit). Waiting cannot fix a wrong or
 * revoked token, so it is never retried and the night ends as fatal. The message never holds a value.
 */
export class CredentialError extends FatalError {
  override readonly name = "CredentialError";

  constructor(where: { readonly variable: string; readonly host: string; readonly method: string; readonly path: string; readonly status: number | string }) {
    super(
      `${where.host} refused ${where.variable} (${where.method} ${where.path}: ${where.status}). The token is wrong, revoked or lacks access; fix the setting and start again.`,
    );
  }
}

export interface AskOptions {
  readonly clock: Pick<Clock, "sleep">;
  readonly tries: number;
  readonly pauseMs: number;
  readonly signal: AbortSignal;
}

export interface Question<T> {
  readonly what: string;
  readonly call: () => Promise<T>;
  readonly accept: (answer: T) => boolean;
  readonly park?: ParkReason;
}

export async function ask<T>(question: Question<T>, options: AskOptions): Promise<T> {
  let problem: unknown;
  for (let attempt = 1; attempt <= options.tries; attempt += 1) {
    options.signal.throwIfAborted();
    if (attempt > 1) await options.clock.sleep(options.pauseMs, options.signal);
    try {
      const answer = await question.call();
      if (question.accept(answer)) return answer;
      problem = new Error("the answer was not recognised");
    } catch (error) {
      // Asking again cannot fix a refused token, nor a git failure such as a stale lock file.
      if (error instanceof CredentialError || error instanceof GitError) throw error;
      problem = error;
    }
  }
  throw new NoAnswerError(question.what, question.park ?? "unexplained", problem);
}

export const isText = (value: unknown): boolean => typeof value === "string" && value !== "";

export const isFlag = (value: unknown): boolean => typeof value === "boolean";

/** An ISO time from an outside service. */
export const isTime = (value: unknown): boolean => isText(value) && !Number.isNaN(Date.parse(value as string));

export const orMissing =
  <T>(accept: (value: T) => boolean) =>
  (value: T | undefined): boolean =>
    value === undefined || accept(value);

const STATUSES: ReadonlySet<unknown> = new Set(["open", "merged", "closed"]);

export function isPullRequest(value: PullRequest): boolean {
  const fields = (value ?? {}) as Partial<PullRequest>;
  return Number.isInteger(fields.number) && STATUSES.has(fields.status) && isText(fields.headSha) && isTime(fields.createdAt);
}
