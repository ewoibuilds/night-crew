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
import { TIRION_MODEL_PROVIDER_ID, type TirionModelProvider } from "./tirion-model-provider.js";

/** The crew keeps its own hash-chained log, so Omega's trace events are not stored a second time. */
export const silentTrace: TraceSink = { record: async () => undefined };

export interface RoleAgent {
  readonly spec: AgentSpec;
  readonly tool: ToolDefinition;
}

/** Which provider each role's agent runs on. Only the Planner reasons with a model; the rest call their tool by rule. */
export const ROLE_PROVIDERS: Readonly<Record<CrewRole, string>> = {
  supervisor: RULE_PROVIDER_ID,
  scout: RULE_PROVIDER_ID,
  planner: TIRION_MODEL_PROVIDER_ID,
  fixer: RULE_PROVIDER_ID,
  verifier: RULE_PROVIDER_ID,
  breaker: RULE_PROVIDER_ID,
  reviewer: RULE_PROVIDER_ID,
  reporter: RULE_PROVIDER_ID,
  watchdog: RULE_PROVIDER_ID,
  sentinel: RULE_PROVIDER_ID,
};

export interface RoleOptions {
  /** The tool's name when it is not `<role>_work`. */
  readonly toolName?: string;
  /** Added to the role's fixed instructions. */
  readonly instructions?: string;
  /** The provider the agent runs on. `RULE_PROVIDER_ID` when not given, for a step that runs by rule. */
  readonly model?: string;
}

export function createRole(
  role: CrewRole,
  inputSchema: JsonObject,
  execute: (input: JsonObject) => Promise<JsonObject>,
  options: RoleOptions = {},
): RoleAgent {
  const { name, does, never } = ROLES[role];
  const work = tool({
    name: options.toolName ?? `${role}_work`,
    description: does,
    inputSchema,
    execute: (input: JsonObject) => execute(input),
  });
  const { spec } = agent({
    id: role,
    name,
    instructions: `${does} Never: ${never}${options.instructions === undefined ? "" : `\n\n${options.instructions}`}`,
    model: options.model ?? RULE_PROVIDER_ID,
    tools: [work.name],
    skills: [],
    toolUseBehavior: "stop_on_first_tool",
  });
  return { spec, tool: work };
}

/** `model` is registered beside the rules when given: the provider of the Planner's ranking. */
export function createRuntime(roles: readonly RoleAgent[], model?: TirionModelProvider): OmegaRuntime {
  const tools = new ToolRegistry();
  for (const role of roles) tools.register(role.tool);
  const providers = new ProviderRegistry().register(new RuleProvider());
  if (model !== undefined) providers.register(model);
  return new OmegaRuntime({
    tools,
    providers,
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
