import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { TIRION_GRACE_MS } from "../config/limits.js";
import { unsafeWorkspace, type HostPaths } from "../config/host.js";
import { ATTEMPT_ID_VARIABLE } from "../domain/attempt-id.js";
import { FatalError } from "../domain/stop-reasons.js";
import type { Mask } from "../runlog/mask.js";
import { readResultFile, readTirionResult, type TirionResult } from "./tirion-result.js";
import { readDeniedAsks, readFailedMessage, streamToKeep } from "./tirion-stream.js";
import type { AttemptContext } from "./types.js";

/** The only names a Tirion child gets. Every other variable of the crew, tokens and webhooks above all, stays out. */
export const TIRION_ENV_NAMES = ["PATH", "HOME", "LANG", ATTEMPT_ID_VARIABLE, "TIRION_HOME"] as const;

/** Built from the allow-list alone. It never reads or copies `process.env`. */
export function tirionEnv(host: Pick<HostPaths, "childPath" | "home" | "tirionHome">, attemptId: string): Record<string, string> {
  return {
    PATH: host.childPath,
    HOME: host.home,
    LANG: "C.UTF-8",
    [ATTEMPT_ID_VARIABLE]: attemptId,
    TIRION_HOME: host.tirionHome,
  };
}

export interface TirionRun {
  readonly args: readonly string[];
  readonly stdin: string;
  /** Outside the worktree, so the guards never see it and the model cannot write it. */
  readonly resultFile: string;
  /** Where the event stream is kept, beside the result file and outside the worktree for the same reason. */
  readonly streamFile: string;
  readonly timeoutSeconds: number;
  /** The most bytes of the stream that are kept; `MAX_STREAM_BYTES` when unset. */
  readonly streamBytes?: number;
  /** Hides secrets in the ask lines before they are cut, so no part of a secret is left. */
  readonly mask?: Mask;
}

/** As much of Tirion's stdout as the crew keeps, the same as the largest result file it reads. */
export const MAX_STREAM_BYTES = 4 * 1024 * 1024;

/** Writes the stream for a person to read, mode 600. A failed write changes nothing: the run is judged by its result file. */
function keepStream(file: string, stdout: string): void {
  try {
    writeFileSync(file, streamToKeep(stdout), { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch {
    // The asks are still read from stdout.
  }
}

/**
 * Starts Tirion in the attempt worktree through `context.run`, then reads its result file as text. A file from an
 * earlier run is removed first, so an old success can never be read for a new run. The JSONL event stream on stdout,
 * capped as it arrives, is kept beside the result file and read for the asks Tirion denied; it never decides the run.
 */
export async function runTirion(context: AttemptContext, host: HostPaths, run: TirionRun): Promise<TirionResult> {
  const unsafe = unsafeWorkspace(context.worktree, host);
  if (unsafe !== undefined) throw new FatalError(`Tirion may not work in this folder: ${unsafe}.`);
  mkdirSync(dirname(run.resultFile), { recursive: true, mode: 0o700 });
  rmSync(run.resultFile, { force: true });
  rmSync(run.streamFile, { force: true });
  const { exitCode, stdout } = await context.run({
    command: host.tirion,
    args: run.args,
    stdin: run.stdin,
    env: tirionEnv(host, context.attemptId),
    timeoutMs: run.timeoutSeconds * 1_000 + TIRION_GRACE_MS,
    maxOutputBytes: run.streamBytes ?? MAX_STREAM_BYTES,
  });
  keepStream(run.streamFile, stdout);
  const result = readTirionResult(exitCode, readResultFile(run.resultFile));
  const deniedAsks = readDeniedAsks(stdout, context.worktree, run.mask);
  const failedMessage = readFailedMessage(stdout, run.mask);
  return {
    ...result,
    ...(deniedAsks === undefined ? {} : { deniedAsks }),
    ...(failedMessage === undefined ? {} : { failedMessage }),
  };
}
