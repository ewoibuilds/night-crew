import type { JsonObject, Message, ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import type { ModelAsk } from "../adapters/types.js";

export const TIRION_MODEL_PROVIDER_ID = "night-crew-tirion-model";

/** What one model run cost, as Tirion reported it. A missing figure is null, never a guess. */
export interface ModelSpend {
  readonly tokens: number | null;
  readonly usdMicros: number | null;
}

/** The provider's own failure. Its message is the crew's words only, never the model's text. */
export class ModelAnswerError extends Error {
  override readonly name = "ModelAnswerError";
}

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

const NEVER = new AbortController().signal;

const FENCE = "```";
const CLOSING_FENCE = `\n${FENCE}`;
const FENCE_WORD = "json";

/**
 * A model may wrap its answer in one Markdown code fence: three backticks, an optional `json` word, only whitespace up
 * to a newline, then the object, then a newline and three backticks at the very end. Nothing else around the object is
 * accepted. Text without such a fence comes back trimmed. Plain string handling, so the time is linear in the length.
 */
export function unfenced(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith(FENCE) || !trimmed.endsWith(CLOSING_FENCE)) return trimmed;
  const afterFence = trimmed.startsWith(FENCE_WORD, FENCE.length) ? FENCE.length + FENCE_WORD.length : FENCE.length;
  const opening = trimmed.indexOf("\n", afterFence);
  const closing = trimmed.length - CLOSING_FENCE.length;
  if (opening === -1 || opening >= closing || trimmed.slice(afterFence, opening).trim() !== "") return trimmed;
  return trimmed.slice(opening + 1, closing).trim();
}

/** The answer as one JSON object, or undefined when it is anything else: no JSON, an array, a value, or more than one. */
export function oneJsonObject(text: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(unfenced(text));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

/** The brief as Tirion reads it: the agent's instructions, then its request, each as it was given. */
const briefOf = (messages: readonly Message[]): string =>
  messages
    .filter(({ role }) => role === "system" || role === "user")
    .map(textOf)
    .join("\n\n");

/**
 * Sends the agent's request to Tirion headless through `ModelAsk` (read-only, no files, no tools), asks for one JSON
 * object and turns it into exactly one call of the agent's one tool. Anything else is an error that the caller handles:
 * no answer, no JSON object, or a second turn, which only happens after the tool refused the arguments. It never asks
 * twice for one run. Each run's spend is kept in `spent`, also for a run whose answer was refused.
 */
export class TirionModelProvider implements ModelProvider {
  readonly id = TIRION_MODEL_PROVIDER_ID;
  readonly supports = ["text"] as const;
  readonly spent: ModelSpend[] = [];

  /** `signal` stops the model run when the request brings none of its own, such as the crew's cancel signal. */
  constructor(
    readonly ask: ModelAsk,
    private readonly signal: AbortSignal = NEVER,
  ) {}

  get model(): string {
    return this.ask.model;
  }

  get promptVersion(): string {
    return this.ask.promptVersion;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.messages.some(({ role }) => role === "tool")) throw new ModelAnswerError("the answer does not have the shape the tool takes");
    const [only, ...others] = request.tools;
    if (only === undefined || others.length > 0) throw new ModelAnswerError(`${request.agent.id} must have exactly one tool`);
    const answer = await this.ask.ask(briefOf(request.messages), request.signal ?? this.signal);
    this.spent.push({ tokens: answer.tokens, usdMicros: answer.usdMicros });
    if (!answer.answered) throw new ModelAnswerError(answer.cause);
    const value = oneJsonObject(answer.text);
    if (value === undefined) throw new ModelAnswerError("the answer is not one JSON object");
    return { content: "", toolCalls: [{ id: `${only.name}-call`, name: only.name, arguments: value }] };
  }
}
