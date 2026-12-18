import { spawnSync } from "node:child_process";
import type { TestContext } from "node:test";

/** Set to 1 only where bubblewrap cannot start, such as inside another sandbox. Nowhere else is a skip allowed. */
export const NO_BWRAP = "NIGHTCREW_TEST_NO_BWRAP";

let probe: string | undefined | null = null;

/** Starts bubblewrap on /bin/true once. Returns why it failed, or undefined when it works. */
function bwrapProblem(): string | undefined {
  if (probe !== null) return probe;
  const result = spawnSync(
    "/usr/bin/bwrap",
    [
      ...["--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--ro-bind", "/usr", "/usr"],
      ...["--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64"],
      ...["--proc", "/proc", "--dev", "/dev", "/bin/true"],
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  const why = result.error?.message ?? (result.stderr.trim() || `exit ${String(result.status ?? result.signal)}`);
  probe = result.status === 0 ? undefined : why;
  return probe;
}

/**
 * True when the test may go on. When bubblewrap cannot start, the test fails, unless NIGHTCREW_TEST_NO_BWRAP=1 is set:
 * then it is skipped, and the reason is printed.
 */
export function bwrapWorks(t: TestContext): boolean {
  const problem = bwrapProblem();
  if (problem === undefined) return true;
  if (process.env[NO_BWRAP] !== "1") {
    throw new Error(`bubblewrap cannot start: ${problem}. Set ${NO_BWRAP}=1 only where a sandbox cannot start another one.`);
  }
  const reason = `bubblewrap cannot start here and ${NO_BWRAP}=1 is set: ${problem}`;
  t.diagnostic(reason);
  t.skip(reason);
  return false;
}
