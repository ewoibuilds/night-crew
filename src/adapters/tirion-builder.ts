import { join } from "node:path";
import type { HostPaths } from "../config/host.js";
import { FIXER_TIRION_LIMITS, type TirionLimits } from "../config/limits.js";
import { FIXER_MODEL, type FixerModel } from "../config/models.js";
import { fixerArgs } from "./tirion-command.js";
import { runTirion } from "./tirion-process.js";
import type { TirionResult } from "./tirion-result.js";
import type { AttemptContext, Builder } from "./types.js";

export interface TirionBuilderOptions {
  readonly host: HostPaths;
  /** Where result files go, such as `state/tirion`. Never inside a worktree. */
  readonly resultFolder: string;
  readonly model?: FixerModel;
  readonly limits?: TirionLimits;
}

/** The real Fixer: one Tirion session in the attempt worktree, with the brief on stdin. */
export class TirionBuilder implements Builder {
  private readonly runs = new Map<string, number>();

  constructor(private readonly options: TirionBuilderOptions) {}

  async fix(context: AttemptContext, brief: string): Promise<TirionResult> {
    const { host, resultFolder, model = FIXER_MODEL, limits = FIXER_TIRION_LIMITS } = this.options;
    const run = (this.runs.get(context.attemptId) ?? 0) + 1;
    this.runs.set(context.attemptId, run);
    const resultFile = join(resultFolder, `${context.attemptId}-fix-${run}.json`);
    const args = fixerArgs({ worktree: context.worktree, resultFile, model, ...limits });
    return runTirion(context, host, { args, stdin: brief, resultFile, timeoutSeconds: limits.timeoutSeconds });
  }
}
