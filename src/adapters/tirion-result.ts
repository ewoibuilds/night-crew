import { readFileSync, statSync } from "node:fs";
import { limitText } from "../util/limit-text.js";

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
}

/**
 * What the crew does after a Tirion run.
 * - `continue`: the run succeeded, and the file agrees.
 * - `fatal`: the command or Tirion's setup is wrong, so every job would fail the same way. The night stops.
 * - `hold_fixer_runs`: Tirion's own budget cap. No new Fixer run starts tonight, as with a used-up limit.
 * - `retry_once`: the connection was lost.
 * - `crew_stopped`: the crew stopped the run, so the run decides nothing; on restart the attempt is settled as `killed`.
 * - `park_denied`: Tirion denied a permission. The job parks, with no retry tonight, since a retry would ask again.
 * - `count_attempt`: anything else uses the attempt.
 */
export type CrewAction = "continue" | "count_attempt" | "retry_once" | "fatal" | "hold_fixer_runs" | "crew_stopped" | "park_denied";

export interface RunJudgement {
  readonly action: CrewAction;
  /** Why, in words for the log. Masked and kept short by the caller. */
  readonly reason: string;
}

const KILLED: ReadonlySet<number> = new Set([130, 143]);
const FINAL_TEXT_BYTES = 300;

const ended = ({ exitCode, classification }: TirionResult): string => `exit code ${exitCode} (${classification})`;

function withText(result: TirionResult): string {
  const text = result.finalText.replace(/\s+/gu, " ").trim();
  return text === "" ? ended(result) : `${ended(result)}: ${limitText(text, FINAL_TEXT_BYTES)}`;
}

const countText = (count: number | null | undefined): string => (count === null || count === undefined ? "not reported" : String(count));

/** Tirion's own counts of a run, in words. A count the run did not report is named so, never guessed. */
export const permissionCounts = ({ permissionsDenied, toolCalls, toolSuccesses }: TirionResult): string =>
  `denied ${countText(permissionsDenied)}, tool calls ${countText(toolCalls)}, tool successes ${countText(toolSuccesses)}`;

/**
 * Judges a run by its exit code and the classification in its result file. A wrong command stops the night, so it can
 * never use up the attempts of every job. A denied permission parks only its own job: the denial already protected the
 * crew. `crewStopped` is true when the crew's own stop ended the run.
 */
export function judgeRun(result: TirionResult, { crewStopped }: { readonly crewStopped: boolean }): RunJudgement {
  const { exitCode, classification } = result;
  if (exitCode === 0) return { action: "continue", reason: ended(result) };
  if (exitCode === 2 || exitCode === 3) return { action: "fatal", reason: `the Tirion command is wrong: ${withText(result)}` };
  if (classification === "permission_fail") {
    return { action: "park_denied", reason: `Tirion denied a permission (${permissionCounts(result)}): ${withText(result)}` };
  }
  if (classification === "budget_cap") return { action: "hold_fixer_runs", reason: `Tirion's budget cap was reached: ${withText(result)}` };
  if (KILLED.has(exitCode) && crewStopped) return { action: "crew_stopped", reason: `the crew stopped the run: ${ended(result)}` };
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

/**
 * The process exit code decides. The file adds detail, and a missing or broken file never turns into a success.
 * `resultText` is the JSON text of the result file, never its path: read it with `readResultFile` first.
 */
function countOf(fields: Record<string, unknown> | undefined, group: string, name: string): number | null {
  const value = fieldsOf(fields?.[group])?.[name];
  return isCount(value) ? value : null;
}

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
    ...(fields?.["structured_output"] === undefined ? {} : { structuredOutput: fields["structured_output"] }),
  };
}
