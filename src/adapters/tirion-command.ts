import type { FixerModel, ModelChoice } from "../config/models.js";

export interface TirionCall {
  readonly worktree: string;
  /** Must contain the attempt id, like the worktree path. */
  readonly resultFile: string;
  readonly timeoutSeconds: number;
  /** Tirion stops the session itself after this many model requests, with its budget cap classification. */
  readonly maxModelRequests: number;
}

export interface FixerCall extends TirionCall {
  readonly model: FixerModel;
}

export interface ReviewerCall extends TirionCall {
  readonly model: ModelChoice;
}

const commonArgs = ({ worktree, resultFile, timeoutSeconds, maxModelRequests }: TirionCall): string[] => [
  "--prompt",
  "-",
  // The event stream on stdout says what was asked; the result file still holds the summary the run is judged by.
  "--format",
  "jsonl",
  "--result-file",
  resultFile,
  "--timeout",
  String(timeoutSeconds),
  "--max-model-requests",
  String(maxModelRequests),
  "--no-subagents",
  "--prompt-permission-mode",
  "fail-on-ask",
  "--shell-sandbox",
  "required",
  "--cd",
  worktree,
  "--ephemeral",
  // Without it the session can run in Tirion's background service, where stopping our command does not stop the work.
  "--in-process",
];

const modelArgs = ({ providerProfile, model }: ModelChoice): string[] => [
  "--build-provider-profile",
  providerProfile,
  "--build-base-model",
  model,
];

export const fixerArgs = (call: FixerCall): string[] => [
  ...commonArgs(call),
  "--access",
  "workspace",
  ...modelArgs(call.model),
  "--reasoning-effort",
  call.model.effort,
];

/**
 * The Planner's command: the Reviewer's flags in ask mode, but every tool denied, run in an empty throwaway folder. The
 * model answers from the brief alone and can read, run or change nothing.
 */
export const plannerArgs = (call: ReviewerCall): string[] => [
  ...commonArgs(call),
  "--mode",
  "ask",
  "--access",
  "workspace",
  "--deny-tool",
  "*",
  ...modelArgs(call.model),
];

export const reviewerArgs = (call: ReviewerCall): string[] => [
  ...commonArgs(call),
  "--mode",
  "ask",
  "--access",
  "workspace",
  ...modelArgs(call.model),
];
