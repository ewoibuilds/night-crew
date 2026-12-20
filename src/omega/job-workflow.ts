import {
  agentStep,
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge,
  workflowLoopEdge,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type JsonObject,
} from "@future-agi/omega-core";
import { NoAnswerError } from "../adapters/ask.js";
import { WorktreeTamperedError } from "../adapters/types.js";
import { breakCandidate } from "../agents/breaker.js";
import { fix } from "../agents/fixer.js";
import { review } from "../agents/reviewer.js";
import * as supervisor from "../agents/supervisor.js";
import * as verifier from "../agents/verifier.js";
import { parked, toToolOutput, type StepResult } from "../domain/step-result.js";
import { asJobStep, JOB_STEPS, STEP_ROLES, type JobStep } from "../domain/steps.js";
import { FatalError } from "../domain/stop-reasons.js";
import { MAX_ATTEMPTS } from "../store/attempts.js";
import type { Job } from "../store/jobs.js";
import { sha256 } from "../util/hash.js";
import { saveHandoff } from "./agent-handoff.js";
import { OrphanAliveError } from "./attempt-commands.js";
import { CheckpointHandler } from "./checkpoint-handler.js";
import { JobRun } from "./job-run.js";
import { createRole, createRuntime, type RoleAgent } from "./runtime.js";
import { timeOf, type CrewServices } from "./services.js";

const STEP_WORK: Readonly<Record<JobStep, (run: JobRun) => Promise<StepResult>>> = {
  lease: supervisor.lease,
  worktree: supervisor.worktree,
  begin_attempt: supervisor.beginAttempt,
  fix,
  fingerprint: verifier.fingerprint,
  verify: verifier.verify,
  break: breakCandidate,
  analyse: verifier.analyse,
  review,
  decide: supervisor.decide,
  gate: verifier.gate,
  push: supervisor.push,
  open_pr: supervisor.openPr,
  update: supervisor.update,
  retest: verifier.retest,
  merge_check: verifier.mergeCheck,
  merge: supervisor.merge,
};

const JOB_ROLES = [...new Set(JOB_STEPS.map((step) => STEP_ROLES[step]))];

export function defineJobWorkflow(roles: readonly RoleAgent[]): AgentWorkflow {
  const order = ["input", ...JOB_STEPS, "output"];
  const steps = JOB_STEPS.map((step) => {
    const role = roles.find(({ spec }) => spec.id === STEP_ROLES[step]);
    if (role === undefined) throw new Error(`No agent for the step ${step}.`);
    return agentStep(step, role.spec, { input: { job: "{{input.job}}", step } });
  });
  return defineWorkflow({
    id: "night-crew-job",
    name: "Night Crew job",
    steps: [inputStep("input"), ...steps, outputStep("output")],
    edges: [
      ...order.slice(1).map((target, index) => workflowEdge(order[index] ?? "input", target)),
      workflowLoopEdge("decide", "begin_attempt", {
        id: "next-attempt",
        maxPasses: MAX_ATTEMPTS,
        until: { path: "output.toolResults.0.content.again", equals: false },
      }),
      // A merge that finds the head or main moved merges nothing and goes back to update the branch.
      workflowLoopEdge("merge", "update", {
        id: "merge-again",
        maxPasses: supervisor.MERGE_PASSES,
        until: { path: "output.toolResults.0.content.again", equals: false },
      }),
    ],
  }).workflow;
}

/** Changes when the order of the steps does. A checkpoint of another order cannot be continued. */
export const workflowHash = (workflow: AgentWorkflow): string =>
  sha256(JSON.stringify({ nodes: workflow.nodes.map(({ id }) => id), edges: workflow.edges }));

/** Problems the crew knows how to report end the job. Anything else is a bug and stops the crew. */
function explain(error: unknown): StepResult {
  if (error instanceof OrphanAliveError) return parked("orphan_alive", error.message);
  if (error instanceof NoAnswerError) return parked(error.park, error.message);
  if (error instanceof WorktreeTamperedError) return parked("worktree_tampered", error.message);
  throw error;
}

async function doStep(run: JobRun, step: JobStep): Promise<StepResult> {
  const { services, job } = run;
  const { limits } = services;
  const delivery = services.store.deliveries.current(job.key);
  if (delivery?.step !== step) throw new FatalError(`The step ${step} has no message of its own.`);
  await services.mailbox.claim(delivery, limits.stepTimeoutMs + limits.leaseMarginMs);
  return STEP_WORK[step](run).catch(explain);
}

interface Failure {
  readonly error: unknown;
}

function createRoles(run: JobRun, onFailure: (failure: Failure) => void): RoleAgent[] {
  const work = async ({ step: name }: JsonObject): Promise<JsonObject> => {
    const step = typeof name === "string" ? asJobStep(name) : undefined;
    if (step === undefined) throw new FatalError(`Unknown step ${String(name)}.`);
    try {
      return toToolOutput(await doStep(run, step));
    } catch (error) {
      onFailure({ error });
      throw error;
    }
  };
  return JOB_ROLES.map((role) => createRole(role, { job: "string", step: "string" }, work));
}

export function currentWorkflowHash(): string {
  return workflowHash(defineJobWorkflow(JOB_ROLES.map((role) => createRole(role, {}, async () => ({})))));
}

/** Runs a job until it ends or the crew is asked to stop. With a saved checkpoint it continues from there. */
export async function runJob(services: CrewServices, job: Job): Promise<void> {
  const { store, mailbox, stop } = services;
  const run = new JobRun(services, job);
  let failure: Failure | undefined;
  const roles = createRoles(run, (problem) => {
    failure ??= problem;
  });
  const workflow = defineJobWorkflow(roles);
  const handler = new CheckpointHandler(run, workflowHash(workflow));
  const runner = new AgentWorkflowRunner({
    runtime: createRuntime(roles),
    agents: roles.map(({ spec }) => spec),
    journal: false,
    onEvent: handler.onEvent,
  });
  const saved = store.checkpoints.latest(job.key);
  if (saved === undefined) {
    store.transaction(() =>
      store.deliveries.ensure(job.key, "lease", "planner", timeOf(services), (delivery) =>
        saveHandoff(services.journal, delivery, "planned", { key: job.key, attemptId: null }),
      ),
    );
    services.journal.publish();
  }
  const first = store.deliveries.current(job.key);
  if (first !== undefined) await mailbox.send(first);

  const input = {
    input: { job: job.key },
    signal: stop.cancel,
    drain: AbortSignal.any([stop.drain, run.finished.signal]),
  };
  const output = await (saved === undefined
    ? runner.run(workflow, input)
    : runner.resume(workflow, input, { checkpoint: JSON.parse(saved.body) as AgentWorkflowCheckpoint }));
  if (handler.failure !== undefined) throw handler.failure.error;
  if (stop.cancel.aborted) return;
  if (failure !== undefined) throw failure.error;
  if (output.status === "failed") {
    throw new FatalError(`The job workflow failed: ${output.steps.findLast(({ error }) => error !== undefined)?.error ?? "no reason given"}`);
  }
}
