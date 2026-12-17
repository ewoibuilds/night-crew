export interface TirionCall {
  readonly worktree: string;
  /** Must contain the attempt id, like the worktree path. */
  readonly resultFile: string;
  readonly timeoutSeconds: number;
}

export interface ReviewerCall extends TirionCall {
  readonly schemaFile: string;
  readonly providerProfile: string;
  readonly baseModel: string;
}

const commonArgs = ({ worktree, resultFile, timeoutSeconds }: TirionCall): string[] => [
  "--prompt",
  "-",
  "--format",
  "result-json",
  "--result-file",
  resultFile,
  "--timeout",
  String(timeoutSeconds),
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

export const fixerArgs = (call: TirionCall): string[] => [...commonArgs(call), "--access", "workspace"];

export const reviewerArgs = (call: ReviewerCall): string[] => [
  ...commonArgs(call),
  "--mode",
  "ask",
  "--access",
  "manual",
  "--output-schema",
  `@${call.schemaFile}`,
  "--build-provider-profile",
  call.providerProfile,
  "--build-base-model",
  call.baseModel,
];
