import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HostPaths } from "../config/host.js";
import { MODEL_PROBE_TIRION_LIMITS, type TirionLimits } from "../config/limits.js";
import { FIXER_MODEL, type ModelChoice } from "../config/models.js";
import { createAttemptId } from "../domain/attempt-id.js";
import { runOutsideCommand } from "../omega/command-runner.js";
import type { Mask } from "../runlog/mask.js";
import { reviewerArgs } from "./tirion-command.js";
import { runTirion } from "./tirion-process.js";
import type { TirionResult } from "./tirion-result.js";
import type { AttemptContext, ModelProbe, ModelProbeAnswer } from "./types.js";

export interface TirionModelProbeOptions {
  readonly host: HostPaths;
  /** Where result files and the throwaway folder go, such as `state/tirion`. Never inside a worktree or a repository. */
  readonly resultFolder: string;
  readonly model?: ModelChoice;
  readonly limits?: TirionLimits;
  readonly mask?: Mask;
}

/** The whole brief of a probe. It needs no file and no tool, so one model request answers it. */
export const PROBE_PROMPT = "This is a reachability check. Answer with the single word OK. Use no tools.";

/** A model step or a token count shows the model answered, whatever else went wrong. */
const answered = ({ exitCode, modelSteps, tokens }: TirionResult): boolean =>
  exitCode === 0 || (modelSteps !== undefined && modelSteps !== null && modelSteps > 0) || tokens !== null;

function answerOf(result: TirionResult): ModelProbeAnswer {
  const detail = `exit code ${result.exitCode} (${result.classification})`;
  if (answered(result)) return { reachable: true, detail: `the model answered: ${detail}` };
  const failed = result.failedMessage === undefined ? {} : { failed: result.failedMessage };
  return { reachable: false, detail: `the model answered no request: ${detail}`, ...failed };
}

/**
 * The cheapest Tirion call the crew knows: the Reviewer's command, with the Reviewer's sandbox, mode and flags, but by
 * default the Fixer's model, the one a night needs first, limited to one model request, in an empty throwaway folder that holds no repository. Only whether the model answered counts.
 */
export class TirionModelProbe implements ModelProbe {
  constructor(private readonly options: TirionModelProbeOptions) {}

  /** The provider profile the probe reaches the model through. */
  get providerProfile(): string {
    return (this.options.model ?? FIXER_MODEL).providerProfile;
  }

  async probe(signal: AbortSignal): Promise<ModelProbeAnswer> {
    const { host, resultFolder, model = FIXER_MODEL, limits = MODEL_PROBE_TIRION_LIMITS, mask } = this.options;
    const attemptId = createAttemptId();
    const name = join(resultFolder, `${attemptId}-probe`);
    const folder = `${name}-folder`;
    const resultFile = `${name}.json`;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const context: AttemptContext = {
        jobKey: "model-probe",
        attemptId,
        worktree: folder,
        signal,
        run: (command) => runOutsideCommand({ ...command, attemptId, worktree: folder, role: "reviewer", signal }),
      };
      const args = reviewerArgs({ worktree: folder, resultFile, model, ...limits });
      const run = { args, stdin: PROBE_PROMPT, resultFile, streamFile: `${name}.jsonl`, timeoutSeconds: limits.timeoutSeconds };
      return answerOf(await runTirion(context, host, { ...run, ...(mask === undefined ? {} : { mask }) }));
    } catch {
      return { reachable: false, detail: "the probe could not run" };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}
