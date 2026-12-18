import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import type { HostPaths } from "../config/host.js";
import { CHECK_TIMEOUT_SECONDS, type CheckTimeouts } from "../config/limits.js";
import { ATTEMPT_ID_VARIABLE } from "../domain/attempt-id.js";
import { FatalError } from "../domain/stop-reasons.js";
import type { Mask } from "../runlog/mask.js";
import { limitText } from "../util/limit-text.js";
import type { AttemptContext, CheckedChange, CommandOutcome, SuiteResult, TestSuite, WorktreeDiff } from "./types.js";

export const MAX_CHECK_OUTPUT_BYTES = 2 * 1024;

/** Syntax newer than Python 3.10 and code that cannot compile, without the library's own lint backlog. */
export const RUFF_ARGS = ["check", "--isolated", "--no-cache", "--target-version", "py310", "--select", "E9,F63,F7,F82", "--output-format", "concise"];

/** `sandbox.sh` exits with this when it is called wrongly, before anything starts. */
const SANDBOX_REFUSED = 125;

export interface CheckSource {
  diff(worktree: string, baseSha: string): Promise<WorktreeDiff>;
  /** Writes the files of a commit into an empty folder, as `git archive` does. */
  exportTree(sha: string, folder: string): Promise<void>;
}

export interface SandboxedChecksOptions {
  readonly host: Pick<HostPaths, "home" | "venvs" | "uvPython" | "gitleaks">;
  /** `scripts/sandbox.sh`. Every check starts through it. */
  readonly sandbox: string;
  /** The crew's `scripts/verify` folder, which holds `api_check.py`. */
  readonly verifyScripts: string;
  /** Each run gets a fresh folder here, named by its attempt id. Never inside a worktree. */
  readonly scratch: string;
  /** The library's top-level package, whose public API must not change. */
  readonly apiPackage: string;
  readonly source: CheckSource;
  readonly mask: Mask;
  readonly timeouts?: CheckTimeouts;
}

interface SandboxedCommand {
  readonly tool: string;
  readonly args: readonly string[];
  readonly ro: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  readonly timeoutSeconds: number;
}

interface Folders {
  readonly base: string;
  readonly tmp: string;
}

/** What a failed check said, or undefined when it passed. */
type Verdict = string | undefined;

const both = ({ stdout, stderr }: CommandOutcome): string => [stdout, stderr].filter((text) => text.trim() !== "").join("\n");

/** Counts Bandit's findings by file and test id, or undefined when the report cannot be read. */
function banditCounts(stdout: string, root: string): { counts: Map<string, number>; lines: Map<string, string[]>; errors: string[] } | undefined {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const { results, errors } = (report ?? {}) as { results?: unknown; errors?: unknown };
  if (!Array.isArray(results) || !Array.isArray(errors)) return undefined;
  const counts = new Map<string, number>();
  const lines = new Map<string, string[]>();
  for (const result of results as Record<string, unknown>[]) {
    const key = `${relative(root, String(result["filename"]))} ${String(result["test_id"])}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    lines.set(key, [...(lines.get(key) ?? []), `line ${String(result["line_number"])}: ${String(result["issue_text"])}`]);
  }
  return { counts, lines, errors: (errors as Record<string, unknown>[]).map((error) => `${relative(root, String(error["filename"]))}: ${String(error["reason"])}`) };
}

/**
 * The Verifier's checks, cheapest first, each in the crew's bubblewrap sandbox: ruff, Bandit, the API check, gitleaks,
 * then pytest on Python 3.10 and 3.14. The first failure ends the run. Every check starts through `context.run`, so it
 * is tracked and stopped with the attempt.
 */
export class SandboxedChecks implements TestSuite {
  constructor(private readonly options: SandboxedChecksOptions) {}

  async run(context: AttemptContext, { baseSha, files }: CheckedChange): Promise<SuiteResult> {
    const folder = join(this.options.scratch, context.attemptId);
    const folders = { base: join(folder, "base"), tmp: join(folder, "tmp") };
    rmSync(folder, { recursive: true, force: true });
    for (const path of Object.values(folders)) mkdirSync(path, { recursive: true, mode: 0o700 });
    try {
      return await this.checks(context, folders, { baseSha, files });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  private async checks(context: AttemptContext, folders: Folders, { baseSha, files }: CheckedChange): Promise<SuiteResult> {
    const python = files.filter((file) => file.endsWith(".py"));
    const checks: [string, () => Promise<Verdict>][] = [];
    if (python.length > 0) {
      checks.push(
        ["ruff", () => this.ruff(context, folders, python)],
        ["bandit", async () => {
          await this.options.source.exportTree(baseSha, folders.base);
          return this.bandit(context, folders, python);
        }],
        ["api", () => this.api(context, folders)],
      );
    }
    checks.push(
      ["gitleaks", () => this.gitleaks(context, folders, baseSha)],
      ["pytest-3.10", () => this.pytest(context, folders, this.options.host.venvs.py310)],
      ["pytest-3.14", () => this.pytest(context, folders, this.options.host.venvs.py314)],
    );
    const ran: string[] = [];
    const checkMs: number[] = [];
    for (const [check, run] of checks) {
      ran.push(check);
      const started = performance.now();
      const failure = await run();
      checkMs.push(Math.round(performance.now() - started));
      if (failure !== undefined) {
        return { passed: false, check, output: limitText(this.options.mask(failure), MAX_CHECK_OUTPUT_BYTES), checks: ran, checkMs };
      }
    }
    return { passed: true, check: ran.at(-1) ?? "", output: "", checks: ran, checkMs };
  }

  private get timeouts(): CheckTimeouts {
    return this.options.timeouts ?? CHECK_TIMEOUT_SECONDS;
  }

  private verifyTools(folders: Folders): string[] {
    return [this.options.host.venvs.verify, this.options.host.uvPython, folders.base];
  }

  private async ruff(context: AttemptContext, folders: Folders, python: readonly string[]): Promise<Verdict> {
    const present = python.map((file) => join(context.worktree, file)).filter((path) => existsSync(path));
    if (present.length === 0) return undefined;
    const outcome = await this.sandboxed(context, folders, {
      tool: join(this.options.host.venvs.verify, "bin", "ruff"),
      args: [...RUFF_ARGS, ...present],
      ro: this.verifyTools(folders),
      timeoutSeconds: this.timeouts.ruff,
    });
    return outcome.exitCode === 0 ? undefined : both(outcome);
  }

  private async banditOn(context: AttemptContext, folders: Folders, root: string, python: readonly string[]): Promise<ReturnType<typeof banditCounts> | string> {
    const present = python.map((file) => join(root, file)).filter((path) => existsSync(path));
    if (present.length === 0) return { counts: new Map(), lines: new Map(), errors: [] };
    const outcome = await this.sandboxed(context, folders, {
      tool: join(this.options.host.venvs.verify, "bin", "bandit"),
      args: ["-f", "json", "-q", ...present],
      ro: this.verifyTools(folders),
      env: { PYTHONDONTWRITEBYTECODE: "1" },
      timeoutSeconds: this.timeouts.bandit,
    });
    const report = outcome.exitCode === 0 || outcome.exitCode === 1 ? banditCounts(outcome.stdout, root) : undefined;
    return report ?? `Bandit gave no readable report (exit ${outcome.exitCode}).\n${both(outcome)}`;
  }

  /** A new finding is a test id whose count rose for a file. A finding the base already had is not new. */
  private async bandit(context: AttemptContext, folders: Folders, python: readonly string[]): Promise<Verdict> {
    const before = await this.banditOn(context, folders, folders.base, python);
    if (typeof before === "string" || before === undefined) return before;
    const after = await this.banditOn(context, folders, context.worktree, python);
    if (typeof after === "string" || after === undefined) return after;
    if (after.errors.length > 0) return `Bandit could not read the change:\n${after.errors.join("\n")}`;
    const rose = [...after.counts].filter(([key, count]) => count > (before.counts.get(key) ?? 0));
    if (rose.length === 0) return undefined;
    return rose
      .map(([key, count]) => [`${key}: ${before.counts.get(key) ?? 0} -> ${count}`, ...(after.lines.get(key) ?? []).map((line) => `  ${line}`)].join("\n"))
      .join("\n");
  }

  private async api(context: AttemptContext, folders: Folders): Promise<Verdict> {
    const { host, verifyScripts, apiPackage } = this.options;
    const outcome = await this.sandboxed(context, folders, {
      tool: join(host.venvs.verify, "bin", "python"),
      args: ["-I", join(verifyScripts, "api_check.py"), folders.base, context.worktree, apiPackage],
      ro: [...this.verifyTools(folders), verifyScripts],
      env: { PYTHONDONTWRITEBYTECODE: "1" },
      timeoutSeconds: this.timeouts.api,
    });
    return outcome.exitCode === 0 ? undefined : both(outcome);
  }

  private async gitleaks(context: AttemptContext, folders: Folders, baseSha: string): Promise<Verdict> {
    const { patch } = await this.options.source.diff(context.worktree, baseSha);
    const outcome = await this.sandboxed(context, folders, {
      tool: this.options.host.gitleaks,
      args: ["stdin", "--redact", "--no-banner"],
      ro: [this.options.host.gitleaks],
      stdin: patch,
      timeoutSeconds: this.timeouts.gitleaks,
    });
    return outcome.exitCode === 0 ? undefined : both(outcome);
  }

  /** Nothing is installed: the worktree is on PYTHONPATH, and no cache or bytecode is written into it. */
  private async pytest(context: AttemptContext, folders: Folders, venv: string): Promise<Verdict> {
    const outcome = await this.sandboxed(context, folders, {
      tool: join(venv, "bin", "python"),
      args: ["-m", "pytest", "-p", "no:cacheprovider", "-o", "addopts=", "-q", "tests"],
      ro: [venv, this.options.host.uvPython],
      env: { PYTHONPATH: context.worktree, PYTHONDONTWRITEBYTECODE: "1" },
      timeoutSeconds: this.timeouts.pytest,
    });
    return outcome.exitCode === 0 ? undefined : both(outcome);
  }

  /**
   * The attempt id goes into the sandbox as a variable, so the crew finds every process a check leaves behind. A stop
   * of the crew ends the check without a verdict.
   */
  private async sandboxed(context: AttemptContext, folders: Folders, command: SandboxedCommand): Promise<CommandOutcome> {
    const env = { [ATTEMPT_ID_VARIABLE]: context.attemptId, ...command.env };
    const args = [
      ...["--work", context.worktree, "--tmp", folders.tmp],
      ...command.ro.flatMap((path) => ["--ro", path]),
      ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      "--",
      command.tool,
      ...command.args,
    ];
    const outcome = await context.run({
      command: this.options.sandbox,
      args,
      env: { HOME: this.options.host.home, LANG: "C.UTF-8" },
      timeoutMs: command.timeoutSeconds * 1_000,
      ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
    });
    context.signal.throwIfAborted();
    if (outcome.exitCode === SANDBOX_REFUSED) {
      throw new FatalError(`The sandbox refused a check: ${this.options.mask(limitText(outcome.stderr.trim(), MAX_CHECK_OUTPUT_BYTES))}`);
    }
    return outcome;
  }
}
