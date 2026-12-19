import type { JsonObject } from "@future-agi/omega-core";
import type { AttemptStatus } from "../store/attempts.js";
import type { HeldBy, JobDetails } from "../store/jobs.js";
import type { HeldLimit } from "../store/night-holds.js";
import type { TokenSpend } from "../store/tokens.js";
import type { Finding } from "./findings.js";
import type { ParkReason } from "./states.js";

/**
 * What one step found out. Steps never change a job themselves: the checkpoint handler saves the result
 * and the checkpoint in one transaction.
 */
export interface StepResult {
  /**
   * `skipped` passes an earlier failure on without doing the step's work. `held` ends the job with its pull request
   * open for a person; only `update` and `merge` return it. `returned` sends the job back to PLANNED with its attempt
   * discarded, because the model could not be reached; only `fix` and `review` return it.
   */
  readonly result: "passed" | "failed" | "skipped" | "parked" | "superseded" | "held" | "returned";
  readonly note: string;
  /** Only `decide` sets this: whether the workflow goes back to a new attempt. */
  readonly again: boolean;
  readonly details?: Partial<JobDetails>;
  readonly attempt?: { readonly id: string; readonly status: AttemptStatus; readonly detail: string };
  readonly findings?: readonly Finding[];
  /** Saves `findings` against this attempt without changing its status. `attempt` wins when both are set. */
  readonly findingsAttemptId?: string;
  readonly park?: ParkReason;
  /** Only a `held` result sets this: the autonomy policy or the merge switch. */
  readonly heldBy?: HeldBy;
  readonly data?: Readonly<Record<string, string | number | boolean | null>>;
  /** One entry per model run of the step, saved with the step. A step that ran no model leaves it empty. */
  readonly spend?: readonly TokenSpend[];
  /** The candidate's diff, masked and cut, kept as evidence for the next candidate's brief. */
  readonly diff?: { readonly attemptId: string; readonly patch: string };
  /** A limit an outside cap used up for the rest of the night, saved with the step. */
  readonly hold?: { readonly what: HeldLimit; readonly note: string };
  /**
   * Only a `returned` result sets this: the model could not be reached. `failed` is the masked, cut message of Tirion's
   * `failed` event, for the run log only.
   */
  readonly outage?: { readonly role: "fixer" | "reviewer"; readonly failed: string | null };
}

type Extra = Omit<StepResult, "result" | "note" | "again">;

export const passed = (note: string, extra: Extra = {}): StepResult => ({ result: "passed", note, again: false, ...extra });

export const skipped = (note: string): StepResult => ({ result: "skipped", note, again: false });

export const parked = (park: ParkReason, note: string, extra: Extra = {}): StepResult => ({
  result: "parked",
  note,
  again: false,
  park,
  ...extra,
});

export const held = (heldBy: HeldBy, note: string, extra: Extra = {}): StepResult => ({
  result: "held",
  note,
  again: false,
  heldBy,
  ...extra,
});

export const failedAttempt = (id: string, note: string, findings: readonly Finding[] = [], extra: Extra = {}): StepResult => ({
  result: "failed",
  note,
  again: false,
  attempt: { id, status: "failed", detail: note },
  findings,
  ...extra,
});

/** The details of a job that holds no attempt, as before its worktree was made. */
const NO_ATTEMPT: Partial<JobDetails> = {
  attemptId: null,
  baseSha: null,
  candidateSha: null,
  fingerprint: null,
  behaviour: null,
  checksSince: null,
};

/**
 * The model was not reached, so the attempt is discarded as if it never started and the job goes back to PLANNED. It
 * uses no attempt and no Fixer run. `note` is the crew's own words.
 */
export const returned = (
  attemptId: string,
  note: string,
  outage: NonNullable<StepResult["outage"]>,
  extra: Omit<Extra, "attempt" | "outage" | "details"> = {},
): StepResult => ({
  result: "returned",
  note,
  again: false,
  attempt: { id: attemptId, status: "discarded", detail: note },
  details: NO_ATTEMPT,
  outage,
  ...extra,
});

const RESULTS: ReadonlySet<unknown> = new Set(["passed", "failed", "skipped", "parked", "superseded", "held", "returned"]);

export const toToolOutput = (result: StepResult): JsonObject => JSON.parse(JSON.stringify(result)) as JsonObject;

/** Reads a result back from the output Omega recorded for the agent step. */
export function fromStepOutput(output: unknown): StepResult {
  const { toolResults } = (output ?? {}) as { toolResults?: readonly { ok?: unknown; content?: unknown }[] };
  const [only] = toolResults ?? [];
  const content = only?.content as Partial<StepResult> | undefined;
  if (only?.ok !== true || !RESULTS.has(content?.result) || typeof content?.note !== "string") {
    throw new Error("A finished step has no readable result.");
  }
  return content as StepResult;
}
