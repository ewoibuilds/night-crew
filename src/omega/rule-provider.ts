import type { JsonObject, Message, ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";

export const RULE_PROVIDER_ID = "night-crew-rules";

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function stepInput(messages: readonly Message[]): JsonObject {
  const request = messages.findLast((message) => message.role === "user");
  const value: unknown = request === undefined ? undefined : JSON.parse(textOf(request));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("A crew step needs a JSON object as its input.");
  }
  return value as JsonObject;
}

/**
 * Calls the one tool its agent has. Agents stop on the first successful tool result, so a second
 * turn only happens after the tool failed, and throwing then fails the step.
 */
export class RuleProvider implements ModelProvider {
  readonly id = RULE_PROVIDER_ID;
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const failed = request.messages.findLast((message) => message.role === "tool");
    if (failed !== undefined) throw new Error(`${request.agent.id} failed: ${textOf(failed)}`);
    const [only, ...others] = request.tools;
    if (only === undefined || others.length > 0) throw new Error(`${request.agent.id} must have exactly one tool.`);
    return {
      content: "",
      toolCalls: [{ id: `${only.name}-call`, name: only.name, arguments: stepInput(request.messages) }],
    };
  }
}
