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
  readonly tokens: number;
  readonly finalText: string;
  readonly structuredOutput?: unknown;
}

export type CrewAction = "continue" | "count_attempt" | "retry_once" | "fatal";

export function crewAction(exitCode: number): CrewAction {
  if (exitCode === 0) return "continue";
  if (exitCode === 2 || exitCode === 3) return "fatal";
  return exitCode === 75 ? "retry_once" : "count_attempt";
}

function totalTokens(usage: unknown): number {
  if (typeof usage !== "object" || usage === null) return 0;
  const { total_tokens: total, input_tokens: input, output_tokens: output } = usage as Record<string, unknown>;
  if (typeof total === "number") return total;
  return (typeof input === "number" ? input : 0) + (typeof output === "number" ? output : 0);
}

function parseFields(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The process exit code decides. The file adds detail, and a missing or broken file never turns into a success. */
export function readTirionResult(exitCode: number, resultFile: string | undefined): TirionResult {
  const fields = parseFields(resultFile);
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
