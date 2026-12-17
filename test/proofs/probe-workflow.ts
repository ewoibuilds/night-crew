import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agent,
  agentStep,
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  ProviderRegistry,
  tool,
  ToolRegistry,
  workflowEdge,
  workflowLoopEdge,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type JsonObject,
} from "@future-agi/omega-core";
import { disableTelemetry } from "../../src/config/telemetry.js";
import { RULE_PROVIDER_ID, RuleProvider } from "../../src/omega/rule-provider.js";
import { appendLine, readLines } from "../support/files.js";

export const LOOP_EDGE_ID = "retry";
export const STEP_INPUT: JsonObject = { job: "job-1" };

type StepAction = (callNumber: number) => JsonObject | Promise<JsonObject>;

export interface Probe {
  readonly workflow: AgentWorkflow;
  readonly runner: AgentWorkflowRunner;
}

export interface ProbeOptions {
  readonly folder: string;
  readonly steps: Readonly<Record<string, StepAction>>;
  readonly loop?: { readonly from: string; readonly to: string; readonly maxPasses: number };
  readonly onEvent?: (event: AgentWorkflowStreamEvent) => void;
}

export const callsFile = (folder: string): string => join(folder, "calls.log");
const checkpointFile = (folder: string): string => join(folder, "checkpoint.json");

export const callsOf = (folder: string, step: string): number =>
  readLines(callsFile(folder)).filter((line) => line === step).length;

export function saveCheckpoint(folder: string): (event: AgentWorkflowStreamEvent) => void {
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeFileSync(`${checkpointFile(folder)}.tmp`, JSON.stringify(event.checkpoint));
    renameSync(`${checkpointFile(folder)}.tmp`, checkpointFile(folder));
  };
}

export function readCheckpoint(folder: string): AgentWorkflowCheckpoint {
  return JSON.parse(readFileSync(checkpointFile(folder), "utf8")) as AgentWorkflowCheckpoint;
}

export function loopPass(checkpoint: AgentWorkflowCheckpoint): unknown {
  const loops = checkpoint.state["loops"] as Record<string, { pass?: number }> | undefined;
  return loops?.[LOOP_EDGE_ID]?.pass;
}

export function buildProbe(options: ProbeOptions): Probe {
  const { folder, steps, loop, onEvent = saveCheckpoint(folder) } = options;
  const tools = new ToolRegistry();
  const names = Object.keys(steps);
  const agents = Object.entries(steps).map(([name, action]) => {
    const definition = tool({
      name: `${name}_tool`,
      description: `Does the ${name} step.`,
      inputSchema: { job: "string" },
      execute: async () => {
        appendLine(callsFile(folder), name);
        return action(callsOf(folder, name));
      },
    });
    tools.register(definition);
    const role = agent({
      id: `${name}-agent`,
      name,
      instructions: `Do the ${name} step.`,
      model: RULE_PROVIDER_ID,
      tools: [definition.name],
      toolUseBehavior: "stop_on_first_tool",
    });
    return { name, spec: role.spec };
  });
  const order = ["input", ...names, "output"];
  const edges = order.slice(1).map((target, index) => workflowEdge(order[index] ?? "input", target));
  if (loop !== undefined) {
    edges.push(
      workflowLoopEdge(loop.from, loop.to, {
        id: LOOP_EDGE_ID,
        maxPasses: loop.maxPasses,
        until: { path: "output.toolResults.0.content.again", equals: false },
      }),
    );
  }
  const { workflow } = defineWorkflow({
    id: "probe",
    name: "Probe",
    steps: [
      inputStep("input"),
      ...agents.map(({ name, spec }) => agentStep(name, spec, { input: STEP_INPUT })),
      outputStep("output"),
    ],
    edges,
  });
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(new RuleProvider()) });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: agents.map(({ spec }) => spec),
    journal: false,
    onEvent,
  });
  return { workflow, runner };
}

const never = (): Promise<JsonObject> => new Promise(() => setInterval(() => undefined, 1_000));

export const twoSteps = (folder: string, hang: boolean): Probe =>
  buildProbe({ folder, steps: { first: () => ({ done: true }), second: () => (hang ? never() : { done: true }) } });

export const loopingSteps = (folder: string, hangOnCall: number, onEvent?: ProbeOptions["onEvent"]): Probe =>
  buildProbe({
    folder,
    steps: {
      begin: () => ({ done: true }),
      work: (call) => (call === hangOnCall ? never() : { done: true }),
      decide: () => ({ again: true }),
    },
    loop: { from: "decide", to: "begin", maxPasses: 3 },
    ...(onEvent === undefined ? {} : { onEvent }),
  });

const [, script, mode, target] = process.argv;
if (script !== undefined && import.meta.url === pathToFileURL(script).href && target !== undefined) {
  disableTelemetry();
  const { workflow, runner } = mode === "loop" ? loopingSteps(target, 2) : twoSteps(target, true);
  await runner.run(workflow, { input: STEP_INPUT });
}
