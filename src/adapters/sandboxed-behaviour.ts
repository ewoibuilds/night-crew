import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostPaths } from "../config/host.js";
import { CHECK_TIMEOUT_SECONDS, type CheckTimeouts } from "../config/limits.js";
import { ATTEMPT_ID_VARIABLE } from "../domain/attempt-id.js";
import { MAX_NAMED_TESTS, namedTests } from "../domain/behaviour.js";
import type { Mask } from "../runlog/mask.js";
import { limitText } from "../util/limit-text.js";
import { changedLines, executedLines, readJunit, type JunitReport, type TestOutcomes } from "./behaviour-files.js";
import { MAX_CHECK_OUTPUT_BYTES, type CheckSource } from "./sandboxed-checks.js";
import type { AttemptContext, BaseRunMemory, BehaviourCheck, BehaviourOutcome, CommandOutcome } from "./types.js";

/** `sandbox.sh` exits with this when it is called wrongly, before anything starts. */
const SANDBOX_REFUSED = 125;

/** The most bytes of a JUnit or coverage report that are read. A larger one is unreadable. */
export const MAX_REPORT_BYTES = 32 * 1024 * 1024;

/** The most bytes of each stream a run keeps. Only the import proof's one line is read. */
const MAX_RUN_OUTPUT_BYTES = 16 * 1024;

/** Seconds the one-line import proof may run. */
const PROOF_SECONDS = 60;

/** The temp folder is bound at /tmp inside the sandbox, so the runs name their files by that path. */
const INSIDE_TMP = "/tmp";

/** Prints the real path of the file the package is imported from, with only the given folder put first on sys.path. */
export const IMPORT_PROOF =
  "import importlib, os, sys; sys.path[0:0] = [sys.argv[1]]; print(os.path.realpath(importlib.import_module(sys.argv[2]).__file__))";

/** pytest's exit codes for a run that ran its tests: all passed, some failed, and (run B only) collection errors. */
const RAN = new Set([0, 1]);
const INTERRUPTED = 2;

export interface SandboxedBehaviourOptions {
  readonly host: Pick<HostPaths, "home" | "venvs" | "uvPython">;
  /** `scripts/sandbox.sh`. Every run starts through it. */
  readonly sandbox: string;
  /** The crew's `scripts/verify` folder, which holds `base_tests.py`. */
  readonly verifyScripts: string;
  /** Each attempt gets a fresh folder here, removed afterwards. Never inside a worktree. */
  readonly scratch: string;
  /** The library's top-level package, which the import proof imports. */
  readonly package: string;
  readonly source: CheckSource;
  readonly mask: Mask;
  readonly timeouts?: CheckTimeouts;
}

interface Folders {
  readonly base: string;
  readonly tmp: string;
}

/** Anything that stops a verdict. Its message is the crew's own words, and becomes the `not_run` notes. */
class NoVerdict extends Error {}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

const isTestFile = (file: string): boolean => file === "tests" || file.startsWith("tests/");

const isDocsFile = (file: string): boolean => file.startsWith("docs/") || /\.(md|rst|txt)$/iu.test(file);

/** Why no library code changed, in words: only tests, only docs, or neither. */
function noLibraryNote(files: readonly string[]): string {
  if (files.length > 0 && files.every(isTestFile)) return "no library code changed: the change touches only tests";
  if (files.length > 0 && files.every(isDocsFile)) return "no library code changed: the change touches only docs";
  return "no library code changed: the change touches no Python file outside tests/";
}

/** True when `path` is `folder` or lies inside it. */
const within = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder.replace(/\/$/u, "")}/`);

function readReport(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_REPORT_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The Breaker's check: do the base's own tests, which passed on the base, still pass against the changed library, and
 * did they run the changed lines? Run A imports the library from the base tree, run B from the candidate worktree;
 * each proves where it imported from first. Every run starts through `context.run` in the crew's sandbox: no network,
 * nothing installed, no cache or bytecode in the worktree, its files only in a fresh scratch folder removed afterwards.
 */
export class SandboxedBehaviour implements BehaviourCheck {
  constructor(private readonly options: SandboxedBehaviourOptions) {}

  private get timeouts(): CheckTimeouts {
    return this.options.timeouts ?? CHECK_TIMEOUT_SECONDS;
  }

  private get python(): string {
    return join(this.options.host.venvs.py310, "bin", "python");
  }

  async compare(
    context: AttemptContext,
    { baseSha }: { readonly baseSha: string; readonly candidateSha: string },
    memory?: BaseRunMemory,
  ): Promise<BehaviourOutcome> {
    const diff = await this.options.source.diff(context.worktree, baseSha);
    const library = diff.files.filter((file) => file.endsWith(".py") && !isTestFile(file));
    if (library.length === 0) return { verdict: "not_covered", notes: noLibraryNote(diff.files), noLibraryChange: true };
    const folder = join(this.options.scratch, `${context.attemptId}-behaviour`);
    const folders = { base: join(folder, "base"), tmp: join(folder, "tmp") };
    rmSync(folder, { recursive: true, force: true });
    for (const path of Object.values(folders)) mkdirSync(path, { recursive: true, mode: 0o700 });
    try {
      const outcome = await this.check(context, folders, { baseSha, library, patch: diff.patch }, memory);
      return { ...outcome, notes: this.notes(outcome.notes) };
    } catch (error) {
      if (!(error instanceof NoVerdict)) throw error;
      return { verdict: "not_run", notes: this.notes(error.message) };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  private notes(text: string): string {
    return limitText(this.options.mask(text), MAX_CHECK_OUTPUT_BYTES);
  }

  private async check(
    context: AttemptContext,
    folders: Folders,
    change: { readonly baseSha: string; readonly library: readonly string[]; readonly patch: string },
    memory: BaseRunMemory | undefined,
  ): Promise<BehaviourOutcome> {
    await this.options.source.exportTree(change.baseSha, folders.base);
    if (!existsSync(join(folders.base, "tests"))) throw new NoVerdict("the base has no tests folder, so no base test could run");
    const saved = memory?.find(change.baseSha);
    let before: TestOutcomes;
    if (saved === undefined) {
      await this.proveImport(context, folders, folders.base, "A");
      const report = await this.pytest(context, folders, "A", folders.base);
      if (report.junit.passed.length + report.junit.failed.length === 0) throw new NoVerdict("run A ran no test on the base");
      before = { passed: report.junit.passed, failed: report.junit.failed };
      memory?.save({ baseSha: change.baseSha, ...before });
    } else {
      before = saved;
    }
    await this.proveImport(context, folders, context.worktree, "B");
    const coverage = this.writeCoverageConfig(context, folders, change.library);
    const after = await this.pytest(context, folders, "B", context.worktree, coverage);
    const executed = executedLines(readReport(coverage.json) ?? "", context.worktree);
    if (executed === undefined) throw new NoVerdict("run B left no readable coverage report");
    const changed = changedLines(change.patch);
    const lines = change.library.reduce((sum, file) => sum + (changed.get(file)?.size ?? 0), 0);
    const ran = change.library.reduce(
      (sum, file) => sum + [...(changed.get(file) ?? [])].filter((line) => executed.get(file)?.has(line) === true).length,
      0,
    );
    return verdictOf({ before, after: after.junit, interrupted: after.exitCode === INTERRUPTED, lines, ran, reused: saved !== undefined });
  }

  /** The coverage config, data file and report live in the temp folder only, and measure the changed library files. */
  private writeCoverageConfig(context: AttemptContext, folders: Folders, library: readonly string[]): { rc: string; json: string } {
    const config = [
      "[run]",
      `data_file = ${INSIDE_TMP}/coverage.data`,
      "include =",
      ...library.map((file) => `    ${join(context.worktree, file)}`),
      "",
    ].join("\n");
    writeFileSync(join(folders.tmp, "coveragerc"), config, { mode: 0o600 });
    return { rc: join(folders.tmp, "coveragerc"), json: join(folders.tmp, "coverage.json") };
  }

  /** The one-line python command that names the file the package is imported from. It must lie inside `library`. */
  private async proveImport(context: AttemptContext, folders: Folders, library: string, run: "A" | "B"): Promise<void> {
    const where = run === "A" ? "the base tree" : "the worktree";
    const outcome = await this.sandboxed(context, folders, [this.python, "-I", "-B", "-c", IMPORT_PROOF, library, this.options.package], PROOF_SECONDS);
    if (outcome.timedOut === true) throw new NoVerdict(`the import proof of run ${run} timed out`);
    if (outcome.exitCode !== 0) throw new NoVerdict(`run ${run} could not import ${this.options.package} from ${where} (exit ${outcome.exitCode})`);
    const path = outcome.stdout.trim().split("\n").at(-1)?.trim() ?? "";
    const accepted = [library, ...(existsSync(library) ? [realpathSync(library)] : [])];
    if (path === "" || !accepted.some((folder) => within(path, folder))) {
      throw new NoVerdict(`run ${run} did not import ${this.options.package} from ${where}, so its result would prove nothing`);
    }
  }

  /** One run of the base's `tests` folder, with the library imported from `library`. */
  private async pytest(
    context: AttemptContext,
    folders: Folders,
    run: "A" | "B",
    library: string,
    coverage?: { rc: string; json: string },
  ): Promise<{ junit: JunitReport; exitCode: number }> {
    const junit = `junit-${run.toLowerCase()}.xml`;
    const measured = coverage === undefined ? [] : [`${INSIDE_TMP}/coveragerc`, `${INSIDE_TMP}/coverage.json`];
    const args = [
      // -I ignores PYTHONDONTWRITEBYTECODE, so -B keeps bytecode, also pytest's rewritten tests, out of the worktree.
      ...[this.python, "-I", "-B", join(this.options.verifyScripts, "base_tests.py"), library, ...measured, "--"],
      ...["-p", "no:cacheprovider", "-o", "addopts=", "--import-mode=importlib", "-q", `--junitxml=${INSIDE_TMP}/${junit}`],
      join(folders.base, "tests"),
    ];
    const seconds = this.timeouts.behaviour;
    const outcome = await this.sandboxed(context, folders, args, seconds);
    if (outcome.timedOut === true) throw new NoVerdict(`run ${run} timed out after ${seconds} s`);
    const ran = RAN.has(outcome.exitCode) || (run === "B" && outcome.exitCode === INTERRUPTED);
    if (!ran) {
      const what = run === "A" ? "the base's tests did not run on the base" : "the base's tests did not run on the change";
      throw new NoVerdict(`run ${run} ended with pytest exit ${outcome.exitCode}, so ${what}`);
    }
    const report = readJunit(readReport(join(folders.tmp, junit)) ?? "");
    if (report === undefined) throw new NoVerdict(`run ${run} left no readable JUnit report`);
    return { junit: report, exitCode: outcome.exitCode };
  }

  /**
   * The attempt id goes into the sandbox as a variable, so the crew finds every process a run leaves behind. A stop of
   * the crew ends the check without a verdict. A sandbox that refuses its call gives no verdict either.
   */
  private async sandboxed(context: AttemptContext, folders: Folders, command: readonly string[], seconds: number): Promise<CommandOutcome> {
    const { host, verifyScripts } = this.options;
    const env = { [ATTEMPT_ID_VARIABLE]: context.attemptId, PYTHONDONTWRITEBYTECODE: "1" };
    const ro = [host.venvs.py310, host.uvPython, folders.base, verifyScripts];
    const args = [
      ...["--work", context.worktree, "--tmp", folders.tmp],
      ...ro.flatMap((path) => ["--ro", path]),
      ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      "--",
      ...command,
    ];
    const outcome = await context.run({
      command: this.options.sandbox,
      args,
      env: { HOME: host.home, LANG: "C.UTF-8" },
      timeoutMs: seconds * 1_000,
      maxOutputBytes: MAX_RUN_OUTPUT_BYTES,
    });
    context.signal.throwIfAborted();
    if (outcome.exitCode === SANDBOX_REFUSED && outcome.timedOut !== true) throw new NoVerdict("the sandbox refused the behaviour check");
    return outcome;
  }
}

interface Compared {
  readonly before: TestOutcomes;
  readonly after: JunitReport;
  /** Run B stopped on collection errors: a base test it never reached counts as failed. */
  readonly interrupted: boolean;
  /** Lines the diff added or changed in library files, and how many of them run B executed. */
  readonly lines: number;
  readonly ran: number;
  readonly reused: boolean;
}

/** The verdict from the two runs. A test that failed on the base is left out and counted. */
export function verdictOf({ before, after, interrupted, lines, ran, reused }: Compared): BehaviourOutcome {
  const failed = new Set(after.failed);
  const seen = new Set([...after.passed, ...after.failed, ...after.skipped]);
  const broken = before.passed.filter((id) => failed.has(id) || (interrupted && !seen.has(id)));
  const extras = [
    ...(before.failed.length > 0 ? [`${plural(before.failed.length, "base test")} already failed on the base and ${before.failed.length === 1 ? "was" : "were"} left out.`] : []),
    ...(reused ? ["Run A on the base was reused from earlier tonight."] : []),
  ];
  const withExtras = (text: string): string => [text, ...extras].join(" ");
  if (broken.length > 0) {
    const named = namedTests(broken);
    const more = broken.length > MAX_NAMED_TESTS ? ` and ${broken.length - MAX_NAMED_TESTS} more` : "";
    const text = `${plural(broken.length, "base test")} that passed on the base ${broken.length === 1 ? "fails" : "fail"} on the change: ${named.join(", ")}${more}.`;
    return { verdict: "broken", notes: withExtras(text), failedTests: named };
  }
  if (lines === 0) return { verdict: "not_covered", notes: withExtras("the base's tests pass against the change, which only removed library lines, so no changed line could run.") };
  if (ran === 0) return { verdict: "not_covered", notes: withExtras(`the base's tests pass against the change but ran none of its ${plural(lines, "changed library line")}.`) };
  return { verdict: "held", notes: withExtras(`the base's tests pass against the change and ran ${ran} of its ${plural(lines, "changed library line")}.`) };
}
