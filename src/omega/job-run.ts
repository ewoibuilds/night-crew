import type { AttemptContext } from "../adapters/types.js";
import type { JobStep } from "../domain/steps.js";
import type { Attempt } from "../store/attempts.js";
import type { Job } from "../store/jobs.js";
import { attemptContext } from "./attempt-commands.js";
import type { CommandRole } from "./command-runner.js";
import type { CrewServices } from "./services.js";

function required<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`The job has no ${what}.`);
  return value;
}

/** One job while its workflow runs. `job` is the copy this worker last saved. */
export class JobRun {
  /** Stops the workflow after the step that finished the job. */
  readonly finished = new AbortController();

  constructor(
    readonly services: CrewServices,
    public job: Job,
  ) {}

  get attempt(): Attempt {
    const { attemptId } = this.job;
    return required(attemptId === null ? undefined : this.services.store.attempts.get(attemptId), "attempt");
  }

  /** True when an earlier step, or a crash, already ended this attempt. */
  get attemptIsOver(): boolean {
    const { status } = this.attempt;
    return status === "failed" || status === "killed";
  }

  get candidateSha(): string {
    return required(this.job.candidateSha, "candidate commit");
  }

  get baseSha(): string {
    return required(this.job.baseSha, "base commit");
  }

  get prNumber(): number {
    return required(this.job.prNumber, "pull request");
  }

  context(role: CommandRole, step: JobStep): AttemptContext {
    return attemptContext(this.services, this.attempt, role, step);
  }
}
