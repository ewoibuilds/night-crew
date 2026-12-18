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
  readonly finalText: string;
  readonly structuredOutput?: unknown;
}

/**
 * What the crew does after a Tirion run.
 * - `continue`: the run succeeded, and the file agrees.
 * - `fatal`: the command or Tirion's setup is wrong, so every job would fail the same way. The night stops.
 * - `hold_fixer_runs`: Tirion's own budget cap. No new Fixer run starts tonight, as with a used-up limit.
 * - `retry_once`: the connection was lost.
 * - `crew_stopped`: the crew stopped the run, so the run decides nothing; on restart the attempt is settled as `killed`.
 * - `count_attempt`: anything else uses the attempt.
 */
export type CrewAction = "continue" | "count_attempt" | "retry_once" | "fatal" | "hold_fixer_runs" | "crew_stopped";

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

/**
 * Judges a run by its exit code and the classification in its result file. A configuration error stops the night,
 * so it can never use up the attempts of every job. `crewStopped` is true when the crew's own stop ended the run.
 */
export function judgeRun(result: TirionResult, { crewStopped }: { readonly crewStopped: boolean }): RunJudgement {
  const { exitCode, classification } = result;
  if (exitCode === 0) return { action: "continue", reason: ended(result) };
  if (exitCode === 2 || exitCode === 3) return { action: "fatal", reason: `the Tirion command is wrong: ${withText(result)}` };
  if (classification === "permission_fail") {
    return { action: "fatal", reason: `Tirion asked for a permission it may not ask for, so its settings are wrong: ${withText(result)}` };
  }
  if (classification === "budget_cap") return { action: "hold_fixer_runs", reason: `Tirion's budget cap was reached: ${withText(result)}` };
  if (KILLED.has(exitCode) && crewStopped) return { action: "crew_stopped", reason: `the crew stopped the run: ${ended(result)}` };
  if (exitCode === 75 || classification === "connection_lost") return { action: "retry_once", reason: `the connection was lost: ${ended(result)}` };
  return { action: "count_attempt", reason: ended(result) };
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** The total, or input plus output when both are given. Anything less is no count, so nothing is guessed. */
function totalTokens(usage: unknown): number | null {
  if (typeof usage !== "object" || usage === null) return null;
  const { total_tokens: total, input_tokens: input, output_tokens: output } = usage as Record<string, unknown>;
  if (isCount(total)) return total;
  return isCount(input) && isCount(output) ? input + output : null;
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
export function readTirionResult(exitCode: number, resultText: string | undefined): TirionResult {
  const fields = parseFields(resultText);
  const classification = EXIT_CLASSIFICATIONS.find((name) => name === fields?.["exit_classification"]) ?? "unknown";
  const agrees = fields !== undefined && fields["exit_code"] === exitCode && classification === "success";
  return {
    exitCode: exitCode === 0 && !agrees ? 1 : exitCode,
    classification,
    sessionId: typeof fields?.["session_id"] === "string" ? fields["session_id"] : "",
    tokens: totalTokens(fields?.["usage"]),
    finalText: typeof fields?.["final_text"] === "string" ? fields["final_text"] : "",
    ...(fields?.["structured_output"] === undefined ? {} : { structuredOutput: fields["structured_output"] }),
  };
}
