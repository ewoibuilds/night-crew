import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HostPaths } from "../config/host.js";
import { PLANNER_TIRION_LIMITS, type TirionLimits } from "../config/limits.js";
import { PLANNER_MODEL, type ReviewerModel } from "../config/models.js";
import { createAttemptId } from "../domain/attempt-id.js";
import { runOutsideCommand } from "../omega/command-runner.js";
import type { Mask } from "../runlog/mask.js";
import { plannerArgs } from "./tirion-command.js";
import { runTirion } from "./tirion-process.js";
import { judgeRun } from "./tirion-result.js";
import type { AttemptContext, ModelAnswer, ModelAsk } from "./types.js";

export interface TirionPlannerOptions {
  readonly host: HostPaths;
  /** Where result files and the throwaway folder go, such as `state/tirion`. Never inside a worktree or a repository. */
  readonly resultFolder: string;
  readonly model?: ReviewerModel;
  readonly limits?: TirionLimits;
  readonly mask?: Mask;
}

/**
 * The Planner's model: one headless Tirion session in ask mode, every tool denied, in an empty throwaway folder that holds
 * no repository, with the same sandbox, flags and environment as the Reviewer, and its own small limits. The brief goes on
 * stdin and the answer is the final text. Nothing it says is trusted: the caller checks it against the crew's own list.
 */
export class TirionPlanner implements ModelAsk {
  readonly model: string;
  readonly promptVersion: string;

  constructor(private readonly options: TirionPlannerOptions) {
    const model = options.model ?? PLANNER_MODEL;
    this.model = `${model.providerProfile}/${model.model}`;
    this.promptVersion = model.promptVersion;
  }

  async ask(prompt: string, signal: AbortSignal): Promise<ModelAnswer> {
    const { host, resultFolder, model = PLANNER_MODEL, limits = PLANNER_TIRION_LIMITS, mask } = this.options;
    const attemptId = createAttemptId();
    const name = join(resultFolder, `${attemptId}-plan`);
    const folder = `${name}-folder`;
    const resultFile = `${name}.json`;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const context: AttemptContext = {
        jobKey: "planner",
        attemptId,
        worktree: folder,
        signal,
        run: (command) => runOutsideCommand({ ...command, attemptId, worktree: folder, role: "reviewer", signal }),
      };
      const args = plannerArgs({ worktree: folder, resultFile, model, ...limits });
      const run = { args, stdin: prompt, resultFile, streamFile: `${name}.jsonl`, timeoutSeconds: limits.timeoutSeconds };
      const result = await runTirion(context, host, { ...run, ...(mask === undefined ? {} : { mask }) });
      const { action, reason } = judgeRun(result, { crewStopped: signal.aborted });
      const spent = { tokens: result.tokens, usdMicros: result.usdMicros ?? null };
      if (action !== "continue") return { answered: false, text: "", cause: `the Planner's model run ended with ${reason}`, ...spent };
      return { answered: true, text: result.finalText, cause: "the model answered", ...spent };
    } catch {
      return { answered: false, text: "", cause: "the Planner's model run could not start", tokens: null, usdMicros: null };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}
