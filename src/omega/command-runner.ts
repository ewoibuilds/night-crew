import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  LocalSandbox,
  type SubagentRunResult,
} from "@future-agi/omega-core";
import { assertAttemptId, ATTEMPT_ID_VARIABLE, containsWholeValue } from "../domain/attempt-id.js";

export type CommandRole = "fixer" | "verifier" | "breaker" | "reviewer" | "supervisor";

export interface OutsideCommand {
  readonly attemptId: string;
  readonly role: CommandRole;
  readonly command: string;
  readonly args: readonly string[];
  readonly worktree: string;
  readonly timeoutMs: number;
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  /** Omega keeps at most this many bytes of each stream, dropping the middle as it arrives. Its own default when unset. */
  readonly maxOutputBytes?: number;
}

/** Some programs hide their environment, so the command line has to name the attempt as well. */
export function assertNamesAttempt(command: Pick<OutsideCommand, "attemptId" | "args" | "role" | "worktree">): void {
  assertAttemptId(command.attemptId);
  if (!containsWholeValue(command.worktree, command.attemptId)) {
    throw new Error(`The worktree of the ${command.role} command must have its attempt id in its path.`);
  }
  if (!command.args.some((arg) => containsWholeValue(arg, command.attemptId))) {
    throw new Error(`The ${command.role} command must carry its attempt id in an argument.`);
  }
}

export async function runOutsideCommand(command: OutsideCommand): Promise<SubagentRunResult> {
  assertNamesAttempt(command);
  const cap = command.maxOutputBytes === undefined ? {} : { maxOutputBytes: command.maxOutputBytes };
  const sandbox = new LocalSandbox({ mode: "local", root: command.worktree, inheritEnv: false, ...cap });
  try {
    return await new CommandSubagentRunner().run({
      task: command.stdin ?? "",
      profile: createShellSubagentProfile({
        id: `night-crew-${command.role}`,
        name: `Night Crew ${command.role}`,
        command: command.command,
        args: command.args,
        env: { ...command.env, [ATTEMPT_ID_VARIABLE]: command.attemptId },
        timeoutMs: command.timeoutMs,
      }),
      sandbox,
      traceValueFree: true,
      ...(command.signal === undefined ? {} : { signal: command.signal }),
    });
  } finally {
    await sandbox.dispose();
  }
}
