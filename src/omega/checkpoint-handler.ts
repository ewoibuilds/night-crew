import type { AgentWorkflowStreamEvent } from "@future-agi/omega-core";
import { isTerminal } from "../domain/states.js";
import { fromStepOutput, type StepResult } from "../domain/step-result.js";
import { asJobStep, STEP_ROLES, type JobStep } from "../domain/steps.js";
import type { JobRun } from "./job-run.js";
import { saveUpdate } from "./save-step.js";

/**
 * Omega waits for this handler before it starts the next step, and an error here ends the run. So no step
 * starts before the one before it is saved.
 */
export class CheckpointHandler {
  failure: { readonly error: unknown } | undefined;
  private finished: { readonly step: JobStep; readonly result: StepResult } | undefined;

  constructor(
    private readonly run: JobRun,
    private readonly workflowHash: string,
  ) {}

  readonly onEvent = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    try {
      await this.handle(event);
    } catch (error) {
      this.failure ??= { error };
      throw error;
    }
  };

  private async handle({ kind, nodeId, step, checkpoint }: AgentWorkflowStreamEvent): Promise<void> {
    if (kind === "workflow.step.finished") {
      const name = asJobStep(nodeId);
      this.finished = name === undefined ? undefined : { step: name, result: fromStepOutput(step?.output) };
      return;
    }
    if (kind !== "workflow.checkpointed" || checkpoint === undefined || checkpoint.phase === "failed") return;
    const { finished, run } = this;
    if (finished === undefined) return;
    this.finished = undefined;
    run.job = await saveUpdate(run.services, {
      job: run.job,
      actor: STEP_ROLES[finished.step],
      result: finished.result,
      checkpoint: {
        step: finished.step,
        nextStep: asJobStep(checkpoint.nextNodeIds[0]),
        workflowHash: this.workflowHash,
        body: JSON.stringify(checkpoint),
      },
    });
    await this.handOver();
  }

  /** Only now, with the step saved, is its message acknowledged and the next one sent. */
  private async handOver(): Promise<void> {
    const { services, job, finished } = this.run;
    // A job back in PLANNED waits for its next run, which starts again from the lease.
    if (isTerminal(job.state) || job.state === "PLANNED") finished.abort();
    await services.mailbox.acknowledgeDone();
    const next = services.store.deliveries.current(job.key);
    if (next !== undefined) await services.mailbox.send(next);
  }
}
