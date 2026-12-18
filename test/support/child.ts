import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export interface ChildHandle {
  readonly process: ChildProcess;
  readonly pid: number;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  /** What the child wrote to stderr so far. It is also shown live. */
  stderr(): string;
}

/** The part of a test that cleans up after it. */
export type Cleanup = Pick<TestContext, "after">;

/** Starts a compiled test module as its own process, and makes sure it never outlives the test. */
export function startChild(t: Cleanup, module: URL, args: readonly string[]): ChildHandle {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(module), ...args], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (child.pid === undefined) throw new Error("The child process did not start.");
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    process.stderr.write(chunk);
  });
  const exited = once(child, "exit").then(([code, signal]) => ({
    code: code as number | null,
    signal: signal as NodeJS.Signals | null,
  }));
  t.after(() => child.kill("SIGKILL"));
  return { process: child, pid: child.pid, exited, stderr: () => stderr };
}

export async function killHard(child: ChildHandle): Promise<void> {
  child.process.kill("SIGKILL");
  await child.exited;
}
