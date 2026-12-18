import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { RUFF_ARGS, SandboxedChecks } from "../../src/adapters/sandboxed-checks.js";
import type { AttemptContext, SuiteResult } from "../../src/adapters/types.js";
import { hostPaths, type HostPaths } from "../../src/config/host.js";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { FatalError } from "../../src/domain/stop-reasons.js";
import { runOutsideCommand } from "../../src/omega/command-runner.js";
import { createMask } from "../../src/runlog/mask.js";
import { readLines, tempFolder } from "../support/files.js";

const BASE_SHA = "a".repeat(40);
const FILE = "library/core.py";
const PATCH = `--- a/${FILE}\n+++ b/${FILE}\n@@ -1,1 +1,1 @@\n-x = 1\n+y = 1`;
const SECRET = "planted-value-for-the-mask";
const LATER_CHECKS = ["api", "gitleaks", "pytest-3.10", "pytest-3.14"] as const;
const ALL_CHECKS = ["ruff", "bandit", ...LATER_CHECKS];

/** The result without its timings, which are checked by shape: one whole number of 0 or more per check that ran. */
function withoutTimings({ checkMs, ...result }: SuiteResult): Omit<SuiteResult, "checkMs"> {
  assert.equal(checkMs.length, result.checks.length, "one time per check that ran");
  for (const ms of checkMs) assert.ok(Number.isInteger(ms) && ms >= 0, String(ms));
  return result;
}

/** One fake for every tool. It writes its call down, then fails only when the plan names it. Bandit counts asserts. */
const fakeTool = (root: string): string => `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const root = ${JSON.stringify(root)};
const tool = path.basename(process.argv[1]);
const venv = path.basename(path.dirname(path.dirname(process.argv[1])));
const args = process.argv.slice(2);
const versions = { py310: "3.10", py314: "3.14" };
const name = tool !== "python" ? tool : args[0] === "-I" ? "api" : "pytest-" + versions[venv];
const stdin = tool === "gitleaks" ? fs.readFileSync(0, "utf8") : "";
const env = { PYTHONPATH: process.env.PYTHONPATH, id: process.env.NIGHTCREW_ATTEMPT_ID, HOME: process.env.HOME };
fs.appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify({ name, args, stdin, cwd: process.cwd(), env }) + "\\n");
const plan = JSON.parse(fs.readFileSync(path.join(root, "plan.json"), "utf8"));
if (name === "bandit") {
  const files = args.filter((arg) => arg.startsWith("/"));
  const results = files.flatMap((filename) => fs.readFileSync(filename, "utf8").split("\\n").flatMap((line, index) =>
    line.includes("assert ") ? [{ filename, test_id: "B101", line_number: index + 1, issue_text: "Use of assert detected." }] : []));
  process.stdout.write(JSON.stringify({ results, errors: [] }));
  process.exit(results.length > 0 ? 1 : 0);
}
if (plan.fail === name) {
  process.stdout.write(plan.output);
  process.exit(1);
}
`;

/** Stands in for sandbox.sh: writes its arguments down and runs the command in the worktree with the --env values. */
const passThrough = (root: string): string => `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(root, "sandbox.jsonl"), JSON.stringify({ args, HOME: process.env.HOME }) + "\\n");
const plan = JSON.parse(fs.readFileSync(path.join(root, "plan.json"), "utf8"));
if (plan.refuse) {
  process.stderr.write("sandbox.sh: --ro does not exist: /missing\\n");
  process.exit(125);
}
const env = { HOME: process.env.HOME };
let work = "";
let index = 0;
for (; args[index] !== "--"; index += 2) {
  if (args[index] === "--work") work = args[index + 1];
  if (args[index] === "--env") env[args[index + 1].split("=")[0]] = args[index + 1].slice(args[index + 1].indexOf("=") + 1);
}
const command = args.slice(index + 1);
const ran = spawnSync(command[0], command.slice(1), { cwd: work, env, stdio: "inherit" });
process.exit(ran.status ?? 1);
`;

interface Call {
  readonly name: string;
  readonly args: string[];
  readonly stdin: string;
  readonly cwd: string;
  readonly env: { readonly PYTHONPATH?: string; readonly id?: string; readonly HOME?: string };
}

interface Setup {
  readonly root: string;
  readonly host: HostPaths;
  readonly scratch: string;
  readonly checks: SandboxedChecks;
  readonly context: AttemptContext;
  readonly stop: AbortController;
  readonly exported: string[];
  plan(plan: { readonly fail?: string; readonly output?: string; readonly refuse?: boolean }): void;
  calls(): Call[];
  sandboxCalls(): { readonly args: string[]; readonly HOME: string }[];
}

function executable(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

function setup(t: TestContext, { base = "x = 1\n", work = "y = 1\n" }: { base?: string; work?: string } = {}): Setup {
  const root = tempFolder(t, "checks");
  const host = hostPaths({ HOME: join(root, "home") });
  for (const tool of [join(host.venvs.verify, "bin", "ruff"), join(host.venvs.verify, "bin", "bandit"), join(host.venvs.verify, "bin", "python")]) {
    executable(tool, fakeTool(root));
  }
  for (const venv of [host.venvs.py310, host.venvs.py314]) executable(join(venv, "bin", "python"), fakeTool(root));
  executable(host.gitleaks, fakeTool(root));
  const sandbox = join(root, "sandbox-stand-in");
  executable(sandbox, passThrough(root));
  const attemptId = createAttemptId();
  const worktree = join(root, "worktrees", attemptId);
  mkdirSync(join(worktree, "library"), { recursive: true });
  writeFileSync(join(worktree, FILE), work);
  const scratch = join(root, "state", "checks");
  const exported: string[] = [];
  const stop = new AbortController();
  const checks = new SandboxedChecks({
    host,
    sandbox,
    verifyScripts: join(root, "crew", "scripts", "verify"),
    scratch,
    apiPackage: "library",
    mask: createMask([SECRET]),
    source: {
      diff: async () => ({ files: [FILE], patch: PATCH }),
      exportTree: async (sha, folder) => {
        exported.push(sha);
        mkdirSync(join(folder, "library"), { recursive: true });
        writeFileSync(join(folder, FILE), base);
      },
    },
  });
  writeFileSync(join(root, "plan.json"), "{}");
  return {
    root,
    host,
    scratch,
    checks,
    stop,
    exported,
    context: {
      jobKey: "AZ-1.key",
      attemptId,
      worktree,
      signal: stop.signal,
      run: (command) => runOutsideCommand({ ...command, attemptId, worktree, role: "verifier" }),
    },
    plan: (plan) => writeFileSync(join(root, "plan.json"), JSON.stringify(plan)),
    calls: () => readLines(join(root, "calls.jsonl")).map((line) => JSON.parse(line) as Call),
    sandboxCalls: () => readLines(join(root, "sandbox.jsonl")).map((line) => JSON.parse(line) as { args: string[]; HOME: string }),
  };
}

const optionValues = (args: readonly string[], name: string): string[] =>
  args.flatMap((arg, index) => (arg === name && index < args.indexOf("--") ? [args[index + 1] ?? ""] : []));

test("the checks run cheapest first, each through the sandbox, and all pass", async (t) => {
  const run = setup(t);
  const { context, host } = run;
  const result = await run.checks.run(context, { baseSha: BASE_SHA, files: [FILE] });
  assert.deepEqual(withoutTimings(result), { passed: true, check: "pytest-3.14", output: "", checks: ALL_CHECKS });
  const calls = run.calls();
  assert.deepEqual(calls.map(({ name }) => name), ["ruff", "bandit", "bandit", "api", "gitleaks", "pytest-3.10", "pytest-3.14"]);
  const [ruff, banditBase, banditCandidate, api, gitleaks, py310] = calls;
  const folder = join(run.scratch, context.attemptId);
  assert.deepEqual(ruff?.args, [...RUFF_ARGS, join(context.worktree, FILE)]);
  assert.deepEqual(banditBase?.args, ["-f", "json", "-q", join(folder, "base", FILE)]);
  assert.deepEqual(banditCandidate?.args, ["-f", "json", "-q", join(context.worktree, FILE)]);
  assert.deepEqual(api?.args, ["-I", join(run.root, "crew", "scripts", "verify", "api_check.py"), join(folder, "base"), context.worktree, "library"]);
  assert.equal(gitleaks?.stdin, PATCH);
  assert.deepEqual(gitleaks?.args, ["stdin", "--redact", "--no-banner"]);
  assert.deepEqual(py310?.args, ["-m", "pytest", "-p", "no:cacheprovider", "-o", "addopts=", "-q", "tests"]);
  assert.equal(py310?.env.PYTHONPATH, context.worktree);
  assert.deepEqual(run.exported, [BASE_SHA]);
  for (const call of calls) {
    assert.equal(call.env.id, context.attemptId, `${call.name} carries the attempt id`);
    assert.equal(call.cwd, context.worktree);
  }

  const sandboxed = run.sandboxCalls();
  assert.equal(sandboxed.length, calls.length, "every check went through the sandbox");
  for (const { args, HOME } of sandboxed) {
    assert.equal(HOME, host.home);
    assert.deepEqual(optionValues(args, "--work"), [context.worktree]);
    assert.deepEqual(optionValues(args, "--tmp"), [join(folder, "tmp")]);
  }
  assert.deepEqual(optionValues(sandboxed[5]?.args ?? [], "--ro"), [host.venvs.py310, host.uvPython]);
  assert.deepEqual(optionValues(sandboxed[4]?.args ?? [], "--ro"), [host.gitleaks]);
  assert.ok(optionValues(sandboxed[3]?.args ?? [], "--ro").includes(join(run.root, "crew", "scripts", "verify")));
  assert.equal(existsSync(folder), false, "the run's scratch folder is removed");
});

test("a failing ruff stops the run before Bandit, named and masked", async (t) => {
  const run = setup(t);
  run.plan({ fail: "ruff", output: `library/core.py:1:1: E999 SyntaxError near ${SECRET}` });
  const result = await run.checks.run(run.context, { baseSha: BASE_SHA, files: [FILE] });
  assert.deepEqual([result.passed, result.check, withoutTimings(result).checks], [false, "ruff", ["ruff"]]);
  assert.match(result.output, /E999 SyntaxError near \[masked\]/);
  assert.equal(result.output.includes(SECRET), false);
  assert.deepEqual(run.calls().map(({ name }) => name), ["ruff"]);
});

test("each later check's failure is named, masked and ends the run", async (t) => {
  const order = ["ruff", "bandit", "bandit", ...LATER_CHECKS];
  for (const check of LATER_CHECKS) {
    const run = setup(t);
    run.plan({ fail: check, output: `${check} failed with ${SECRET}` });
    const result = await run.checks.run(run.context, { baseSha: BASE_SHA, files: [FILE] });
    const ran = ALL_CHECKS.slice(0, ALL_CHECKS.indexOf(check) + 1);
    assert.deepEqual(withoutTimings(result), { passed: false, check, output: `${check} failed with [masked]`, checks: ran }, check);
    assert.deepEqual(run.calls().map(({ name }) => name), order.slice(0, order.indexOf(check) + 1), check);
  }
});

test("Bandit fails only on a finding the base did not have", async (t) => {
  const kept = setup(t, { base: "assert x\n", work: "assert y\n" });
  assert.equal((await kept.checks.run(kept.context, { baseSha: BASE_SHA, files: [FILE] })).passed, true);

  const rose = setup(t, { base: "assert x\n", work: "assert y\nassert z\n" });
  const result = await rose.checks.run(rose.context, { baseSha: BASE_SHA, files: [FILE] });
  assert.deepEqual([result.passed, result.check], [false, "bandit"]);
  assert.equal(result.output, `${FILE} B101: 1 -> 2\n  line 1: Use of assert detected.\n  line 2: Use of assert detected.`);

  const added = setup(t, { work: "assert y\n" });
  const fromNothing = await added.checks.run(added.context, { baseSha: BASE_SHA, files: [FILE] });
  assert.match(fromNothing.output, /B101: 0 -> 1/);
});

test("a check's output is cut to 2 KiB", async (t) => {
  const run = setup(t);
  run.plan({ fail: "pytest-3.14", output: "F".repeat(10_000) });
  const result = await run.checks.run(run.context, { baseSha: BASE_SHA, files: [FILE] });
  assert.ok(Buffer.byteLength(result.output) <= 2 * 1024);
  assert.match(result.output, /\[cut, 10000 bytes in all\]$/);
});

test("a change without Python files runs only gitleaks and pytest", async (t) => {
  const run = setup(t);
  const result = await run.checks.run(run.context, { baseSha: BASE_SHA, files: ["README.md"] });
  assert.equal(result.passed, true);
  assert.deepEqual(withoutTimings(result).checks, ["gitleaks", "pytest-3.10", "pytest-3.14"]);
  assert.deepEqual(run.calls().map(({ name }) => name), ["gitleaks", "pytest-3.10", "pytest-3.14"]);
  assert.deepEqual(run.exported, []);
});

test("a sandbox that refuses its call stops the night instead of failing the attempt", async (t) => {
  const run = setup(t);
  run.plan({ refuse: true });
  await assert.rejects(run.checks.run(run.context, { baseSha: BASE_SHA, files: [FILE] }), FatalError);
});

test("a stop of the crew ends the checks without a verdict", async (t) => {
  const run = setup(t);
  run.stop.abort();
  await assert.rejects(run.checks.run(run.context, { baseSha: BASE_SHA, files: [FILE] }), { name: "AbortError" });
  assert.deepEqual(run.calls().map(({ name }) => name), ["ruff"]);
});
