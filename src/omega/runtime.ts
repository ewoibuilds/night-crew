import {
  agent,
  OmegaRuntime,
  ProviderRegistry,
  tool,
  ToolRegistry,
  type AgentSpec,
  type JsonObject,
  type ToolDefinition,
  type TraceSink,
} from "@future-agi/omega-core";
import { ROLES } from "../agents/roles.js";
import type { CrewRole } from "../domain/steps.js";
import { RULE_PROVIDER_ID, RuleProvider } from "./rule-provider.js";

/** The crew keeps its own hash-chained log, so Omega's trace events are not stored a second time. */
export const silentTrace: TraceSink = { record: async () => undefined };

export interface RoleAgent {
  readonly spec: AgentSpec;
  readonly tool: ToolDefinition;
}

export function createRole(
  role: CrewRole,
  inputSchema: Readonly<Record<string, "string">>,
  execute: (input: JsonObject) => Promise<JsonObject>,
): RoleAgent {
  const { name, does, never } = ROLES[role];
  const work = tool({
    name: `${role}_work`,
    description: does,
    inputSchema,
    execute: (input: JsonObject) => execute(input),
  });
  const { spec } = agent({
    id: role,
    name,
    instructions: `${does} Never: ${never}`,
    model: RULE_PROVIDER_ID,
    tools: [work.name],
    skills: [],
    toolUseBehavior: "stop_on_first_tool",
  });
  return { spec, tool: work };
}

export function createRuntime(roles: readonly RoleAgent[]): OmegaRuntime {
  const tools = new ToolRegistry();
  for (const role of roles) tools.register(role.tool);
  return new OmegaRuntime({
    tools,
    providers: new ProviderRegistry().register(new RuleProvider()),
    trace: silentTrace,
    autoTracing: false,
    // Omega's journal refuses to run an interrupted step again. Our intents make that safe instead.
    journal: false,
    preFinishCheck: false,
  });
}

/** Runs one role outside a job workflow. An error in its work comes back as it was thrown. */
export async function runRole<T>(role: CrewRole, work: () => Promise<T>): Promise<T> {
  let outcome: { readonly value: T } | undefined;
  let failure: { readonly error: unknown } | undefined;
  const worker = createRole(role, {}, async () => {
    try {
      outcome = { value: await work() };
      return { done: true };
    } catch (error) {
      failure = { error };
      throw error;
    }
  });
  const run = createRuntime([worker]).run(worker.spec, { input: "{}" });
  await run.catch((error: unknown) => {
    failure ??= { error };
  });
  if (failure !== undefined) throw failure.error;
  if (outcome === undefined) throw new Error(`The ${role} ended without doing its work.`);
  return outcome.value;
}
