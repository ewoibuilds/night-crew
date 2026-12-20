import { readFileSync, statSync } from "node:fs";
import { asksText, type DeniedAsks } from "./tirion-stream.js";

export const EXIT_CLASSIFICATIONS = [
  "success",
  "incomplete",
  "failure",
  "permission_fail",
  "structured_output_invalid",
  "budget_cap",
  "connection_lost",
  "cancelled",
] as const;

export type ExitClassification = (typeof EXIT_CLASSIFICATIONS)[number];

export interface TirionResult {
  readonly exitCode: number;
  readonly classification: ExitClassification | "unknown";
  readonly sessionId: string;
  /** Null when the run reported no count. A missing count is never read as 0. */
  readonly tokens: number | null;
  /** Tirion's cost estimate in millionths of a dollar, at API prices. Missing or null when the run reported none. */
  readonly usdMicros?: number | null;
  readonly finalText: string;
  readonly structuredOutput?: unknown;
  /** `permissions.denied` from the result file. Missing or null when the run reported no count. */
  readonly permissionsDenied?: number | null;
  /** `tools.calls` from the result file. Missing or null when the run reported no count. */
  readonly toolCalls?: number | null;
  /** `tools.successes` from the result file. Missing or null when the run reported no count. */
  readonly toolSuccesses?: number | null;
  /** The asks Tirion denied, read from the run's event stream. Missing when the stream recorded none. */
  readonly deniedAsks?: DeniedAsks;
  /** `model_steps` from the result file: the model requests that were answered. Missing or null when not reported. */
  readonly modelSteps?: number | null;
  /**
   * Set when the event stream holds a `failed` event: its message, cleaned, masked and cut, for the run log only. It is
   * Tirion's text, so it never reaches a note, Slack or a pull request. Empty when the event had no message.
   */
  readonly failedMessage?: string;
}

/**
 * What the crew does after a Tirion run.
 * - `continue`: the run succeeded, and the file agrees.
 * - `fatal`: the command or Tirion's setup is wrong, so every job would fail the same way. The night stops.
 * - `hold_fixer_runs`: Tirion's own budget cap. No new Fixer run starts tonight, as with a used-up limit.
 * - `retry_once`: the connection was lost.
 * - `crew_stopped`: the crew stopped the run, so the run decides nothing; on restart the attempt is settled as `killed`.
 * - `park_denied`: Tirion denied a permission. The job parks, with no retry tonight, since a retry would ask again.
 * - `model_unavailable`: the run failed before the model answered any request. An outage of an outside service: the
 *   attempt is not spent, the job goes back to PLANNED and the night waits for the model.
 * - `count_attempt`: anything else uses the attempt.
 */
export type CrewAction =
  | "continue"
  | "count_attempt"
  | "retry_once"
  | "fatal"
  | "hold_fixer_runs"
  | "crew_stopped"
  | "park_denied"
  | "model_unavailable";

export interface RunJudgement {
  readonly action: CrewAction;
  /**
   * Why, in words for the log, Slack and the Morning Report. Built by the crew alone: the exit code, the classification,
   * Tirion's counts and the recorded asks, never the model's own text. Masked by the caller.
   */
  readonly reason: string;
}

const KILLED: ReadonlySet<number> = new Set([130, 143]);

const ended = ({ exitCode, classification }: TirionResult): string => `exit code ${exitCode} (${classification})`;

const countText = (count: number | null | undefined): string => (count === null || count === undefined ? "not reported" : String(count));

/** Tirion's own counts of a run, in words. A count the run did not report is named so, never guessed. */
export const permissionCounts = ({ permissionsDenied, toolCalls, toolSuccesses }: TirionResult): string =>
  `denied ${countText(permissionsDenied)}, tool calls ${countText(toolCalls)}, tool successes ${countText(toolSuccesses)}`;

/**
 * The run failed before the model answered a single request: no model step and no token count in the result file, and
 * a `failed` event in the stream. Only fields the crew already reads decide it, never Tirion's text.
 */
export function modelNeverAnswered({ exitCode, classification, modelSteps, tokens, failedMessage }: TirionResult): boolean {
  if (exitCode === 0 || classification === "success") return false;
  const noStep = modelSteps === undefined || modelSteps === null || modelSteps === 0;
  return noStep && tokens === null && failedMessage !== undefined;
}

/**
 * Tirion's own words, from its docs on Claude plan failures, for a plan whose usage limit is reached: "quota
 * exhausted; resets in <time> (<local time>)", "the stated reset <time> has passed", or a plan "out of quota".
 */
const PLAN_LIMIT = /quota exhausted; resets in|the stated reset\b.*\bhas passed|\bout of quota\b/iu;

/** Tirion's words for a Claude plan sign-in that lapsed: "Claude Code isn't signed in", or signed in, "not a Claude plan". */
const PLAN_SIGN_IN = /Claude Code isn't signed in|Claude Code is signed in with .*, not a Claude plan/iu;

/**
 * The model's plan stopped the run: its usage limit, or its sign-in. Tirion exits 1 for a provider's refusal, as for
 * other failures, so only the words of its `failed` event tell these apart. They decide the action and never reach
 * the reason. Words Tirion's docs do not name (such as a bare "token expired") stay an ordinary failure.
 */
export function planStopped({ exitCode, classification, failedMessage }: TirionResult): "usage_limit" | "sign_in" | undefined {
  if (exitCode === 0 || classification === "success" || failedMessage === undefined) return undefined;
  if (PLAN_LIMIT.test(failedMessage)) return "usage_limit";
  return PLAN_SIGN_IN.test(failedMessage) ? "sign_in" : undefined;
}

/**
 * Judges a run by its exit code and the classification in its result file. A wrong command stops the night, so it can
 * never use up the attempts of every job. A denied permission parks only its own job: the denial already protected the
 * crew. `crewStopped` is true when the crew's own stop ended the run. The final text never reaches the reason: it can
 * carry text planted in the repository or an issue, and the reason goes to Slack.
 */
export function judgeRun(result: TirionResult, { crewStopped }: { readonly crewStopped: boolean }): RunJudgement {
  const { exitCode, classification } = result;
  if (exitCode === 0) return { action: "continue", reason: ended(result) };
  if (exitCode === 2 || exitCode === 3) return { action: "fatal", reason: `the Tirion command is wrong: ${ended(result)}` };
  if (classification === "permission_fail") {
    const reason = `Tirion denied a permission (${permissionCounts(result)}), ${ended(result)}; ${asksText(result.deniedAsks)}`;
    return { action: "park_denied", reason };
  }
  if (classification === "budget_cap") return { action: "hold_fixer_runs", reason: `Tirion's budget cap was reached: ${ended(result)}` };
  if (KILLED.has(exitCode) && crewStopped) return { action: "crew_stopped", reason: `the crew stopped the run: ${ended(result)}` };
  // Even after model steps: the plan, not the job, stopped the run, so the attempt is not spent.
  const plan = planStopped(result);
  if (plan !== undefined) {
    const why = plan === "usage_limit" ? "the Claude plan's usage limit is reached" : "the Claude plan's sign-in lapsed";
    return { action: "model_unavailable", reason: `${why}: ${ended(result)}` };
  }
  if (modelNeverAnswered(result)) {
    return { action: "model_unavailable", reason: `the model answered no request (no model step, no token count): ${ended(result)}` };
  }
  if (exitCode === 75 || classification === "connection_lost") return { action: "retry_once", reason: `the connection was lost: ${ended(result)}` };
  return { action: "count_attempt", reason: ended(result) };
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

const fieldsOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * Tirion 0.5.0 puts the counts under `usage.session`: input plus output when both are given. Reasoning tokens are part
 * of the output there and cache tokens part of the input, so neither is added again. Else the older shape at the top of
 * `usage`: the total, or input plus output. Anything less is no count, so nothing is guessed.
 */
function totalTokens(usage: unknown): number | null {
  const top = fieldsOf(usage);
  if (top === undefined) return null;
  const session: Record<string, unknown> = fieldsOf(top["session"]) ?? {};
  const { input_tokens: sessionInput, output_tokens: sessionOutput } = session;
  if (isCount(sessionInput) && isCount(sessionOutput)) return sessionInput + sessionOutput;
  const { total_tokens: total, input_tokens: input, output_tokens: output } = top;
  if (isCount(total)) return total;
  return isCount(input) && isCount(output) ? input + output : null;
}

/** `usage.session.estimated_usd_micros`, the only source of cost. Anything else is no estimate. */
function estimatedUsdMicros(usage: unknown): number | null {
  const estimate = fieldsOf(fieldsOf(usage)?.["session"])?.["estimated_usd_micros"];
  return isCount(estimate) ? estimate : null;
}

function parseFields(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** A result file larger than this is not read, and so is no success. */
export const MAX_RESULT_BYTES = 4 * 1024 * 1024;

/** The text of a result file, or undefined when it is missing, unreadable or too large. Pass it to `readTirionResult`. */
export function readResultFile(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_RESULT_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function countOf(fields: Record<string, unknown> | undefined, group: string, name: string): number | null {
  const value = fieldsOf(fields?.[group])?.[name];
  return isCount(value) ? value : null;
}

/**
 * The process exit code decides. The file adds detail, and a missing or broken file never turns into a success.
 * `resultText` is the JSON text of the result file, never its path: read it with `readResultFile` first.
 */

export function readTirionResult(exitCode: number, resultText: string | undefined): TirionResult {
  const fields = parseFields(resultText);
  const classification = EXIT_CLASSIFICATIONS.find((name) => name === fields?.["exit_classification"]) ?? "unknown";
  const agrees = fields !== undefined && fields["exit_code"] === exitCode && classification === "success";
  return {
    exitCode: exitCode === 0 && !agrees ? 1 : exitCode,
    classification,
    sessionId: typeof fields?.["session_id"] === "string" ? fields["session_id"] : "",
    tokens: totalTokens(fields?.["usage"]),
    usdMicros: estimatedUsdMicros(fields?.["usage"]),
    finalText: typeof fields?.["final_text"] === "string" ? fields["final_text"] : "",
    permissionsDenied: countOf(fields, "permissions", "denied"),
    toolCalls: countOf(fields, "tools", "calls"),
    toolSuccesses: countOf(fields, "tools", "successes"),
    modelSteps: countOf({ steps: fields }, "steps", "model_steps"),
    ...(fields?.["structured_output"] === undefined ? {} : { structuredOutput: fields["structured_output"] }),
  };
}
