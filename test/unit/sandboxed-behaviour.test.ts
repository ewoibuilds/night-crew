import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { changedLines, executedLines, readJunit } from "../../src/adapters/behaviour-files.js";
import { IMPORT_PROOF, SandboxedBehaviour } from "../../src/adapters/sandboxed-behaviour.js";
import type { AttemptCommand, AttemptContext, BaseRunMemory, CommandOutcome } from "../../src/adapters/types.js";
import { hostPaths } from "../../src/config/host.js";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { createMask } from "../../src/runlog/mask.js";
import { CrewStore } from "../../src/store/store.js";
import { tempFolder } from "../support/files.js";

const BASE_SHA = "b".repeat(40);
const RUN_ID = "2026-12-20T00-00-00Z-abc123";
const AT = "2026-12-20T00:10:00.000Z";
const FILE = "library/core.py";
const SECRET = "planted-value-for-the-mask";
/** Line 2 of the library file changed. */
const PATCH = `diff --git a/${FILE} b/${FILE}\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1,3 +1,3 @@\n def value():\n-    return 1\n+    return 2\n \n`;

type Outcome = "pass" | "fail" | "error" | "skip";

/** A pytest JUnit report with these test ids, `classname::name`. */
function junit(cases: readonly (readonly [string, Outcome])[]): string {
  const body = cases
    .map(([id, outcome]) => {
      const split = id.lastIndexOf("::");
      const attrs = `classname="${id.slice(0, split).replace(/"/gu, "&quot;")}" name="${id.slice(split + 2).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")}"`;
      const child = { pass: "", fail: '<failure message="boom">trace</failure>', error: '<error message="e"/>', skip: '<skipped message="s"/>' }[outcome];
      return child === "" ? `<testcase ${attrs} time="0.1"/>` : `<testcase ${attrs} time="0.1">${child}</testcase>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest">${body}</testsuite></testsuites>`;
}

const coverage = (lines: readonly number[]): string => JSON.stringify({ files: { [FILE]: { executed_lines: lines } } });

interface Plan {
  junitA?: string;
  junitB?: string;
  exitA?: number;
  exitB?: number;
  coverage?: string;
  /** Where the import proof says each run imported the package from. */
  proofA?: string;
  proofB?: string;
  timeout?: "A" | "B";
  refuse?: boolean;
}

interface Call {
  readonly kind: "proof" | "pytest";
  readonly run: "A" | "B";
  readonly command: AttemptCommand;
  readonly inside: readonly string[];
}

const GREEN_A = junit([["tests.test_core::test_value", "pass"], ["tests.test_core::test_other", "pass"], ["tests.test_core::test_red", "fail"]]);

interface Setup {
  readonly behaviour: SandboxedBehaviour;
  context: AttemptContext;
  readonly calls: Call[];
  readonly scratch: string;
  readonly root: string;
  plan: Plan;
  files: readonly string[];
}

function setup(t: TestContext, plan: Plan = {}, root = tempFolder(t, "behaviour")): Setup {
  const host = hostPaths({ HOME: join(root, "home") });
  const attemptId = createAttemptId();
  const worktree = join(root, "worktrees", attemptId);
  mkdirSync(join(worktree, "library"), { recursive: true });
  writeFileSync(join(worktree, FILE), "def value():\n    return 2\n");
  const scratch = join(root, "state", "scratch");
  const calls: Call[] = [];
  const state: Setup = {
    plan,
    files: [FILE],
    calls,
    scratch,
    root,
    behaviour: new SandboxedBehaviour({
      host,
      sandbox: join(root, "sandbox.sh"),
      verifyScripts: join(root, "crew", "scripts", "verify"),
      scratch,
      package: "library",
      mask: createMask([SECRET]),
      source: {
        diff: async () => ({ files: state.files, patch: PATCH }),
        exportTree: async (_sha, folder) => {
          mkdirSync(join(folder, "library"), { recursive: true });
          mkdirSync(join(folder, "tests"), { recursive: true });
          writeFileSync(join(folder, FILE), "def value():\n    return 1\n");
        },
      },
    }),
    context: {
      jobKey: "AZ-1.key",
      attemptId,
      worktree,
      signal: new AbortController().signal,
      run: async (command): Promise<CommandOutcome> => {
        const { plan: now } = state;
        if (now.refuse === true) return { exitCode: 125, stdout: "", stderr: "sandbox.sh: refused" };
        const split = command.args.indexOf("--");
        const options = command.args.slice(0, split);
        const inside = command.args.slice(split + 1);
        const tmp = options[options.indexOf("--tmp") + 1] ?? "";
        if (inside[3] === "-c") {
          const run = inside[5] === worktree ? "B" : "A";
          calls.push({ kind: "proof", run, command, inside });
          const where = (run === "A" ? now.proofA : now.proofB) ?? join(inside[5] ?? "", "library", "__init__.py");
          return { exitCode: 0, stdout: `${where}\n`, stderr: "" };
        }
        const run = inside[4] === worktree ? "B" : "A";
        calls.push({ kind: "pytest", run, command, inside });
        if (now.timeout === run) return { exitCode: 124, stdout: "", stderr: "", timedOut: true };
        const report = run === "A" ? (now.junitA ?? GREEN_A) : now.junitB;
        if (report !== undefined) writeFileSync(join(tmp, `junit-${run.toLowerCase()}.xml`), report);
        if (run === "B" && now.coverage !== undefined) writeFileSync(join(tmp, "coverage.json"), now.coverage);
        return { exitCode: (run === "A" ? now.exitA : now.exitB) ?? 0, stdout: `output with ${SECRET}`, stderr: "" };
      },
    },
  };
  return state;
}

function memoryOf(store: CrewStore): BaseRunMemory {
  return {
    find: (baseSha) => store.baseTestRuns.find(RUN_ID, baseSha),
    save: (run) => store.baseTestRuns.save(RUN_ID, { ...run, at: AT }),
  };
}

function openStore(file: string): CrewStore {
  const store = CrewStore.open(file);
  store.db.prepare("INSERT OR IGNORE INTO runs (run_id, started_at) VALUES (?, ?)").run(RUN_ID, AT);
  return store;
}

const compare = (run: Setup, memory?: BaseRunMemory) => run.behaviour.compare(run.context, { baseSha: BASE_SHA, candidateSha: "c".repeat(40) }, memory);

test("the reports are read: JUnit outcomes by id, changed lines from the diff, executed lines from coverage", () => {
  const report = readJunit(junit([["a::t1", "pass"], ["a::t2", "fail"], ["a::t3", "error"], ["a::t4", "skip"], ["a::t1", "error"]]));
  assert.deepEqual(report, { passed: [], failed: ["a::t1", "a::t2", "a::t3"], skipped: ["a::t4"] }, "an error in teardown fails a test that passed");
  assert.equal(readJunit("not xml"), undefined);
  assert.deepEqual([...(changedLines(PATCH).get(FILE) ?? [])], [2]);
  assert.deepEqual([...(executedLines(JSON.stringify({ files: { "/w/library/core.py": { executed_lines: [1, 2] } } }), "/w")?.get(FILE) ?? [])], [1, 2]);
  assert.equal(executedLines("{}", "/w"), undefined);
});

test("JUnit attributes take spaces around =, unescaped values and stray text; ids come back in code unit order", () => {
  const xml =
    '<testsuite><testcase  classname = "a"  name="x &amp; y" doc="= = \'" /><testcase\tstray name\n=\t"t2" classname="a"></testcase>' +
    '<testcases name="not a case"/><testcase name="open" classname="a"><skipped/></testcase></testsuite>';
  assert.deepEqual(readJunit(xml), { passed: ["a::t2", "a::x & y"], failed: [], skipped: ["a::open"] });
  const names = ["b", "B", "a_1", "a.1", "A", "_z", "Z9", "a10", "a9"];
  const report = readJunit(junit(names.map((name) => [`tests::${name}`, "pass"] as const)));
  assert.deepEqual(report?.passed, ["A", "B", "Z9", "_z", "a.1", "a10", "a9", "a_1", "b"].map((name) => `tests::${name}`));
  assert.deepEqual(readJunit(`<testsuite><testcase name="t"${" ".repeat(10_000)}`), { passed: [], failed: [], skipped: [] }, "no case without a closing >");
});

test("a large JUnit report with spaces and = in its attributes is read in one pass, under a second", () => {
  const noise = ` doc="${"= ".repeat(40)}" x${" ".repeat(60)}y ${"=".repeat(30)} z  =  "${" ".repeat(40)}"`;
  const cases = Array.from({ length: 20_000 }, (_, index) => {
    const attrs = `classname = "tests.test_big"${noise} name  =  "test_${index}"`;
    return index % 3 === 0 ? `<testcase ${attrs}><failure message="a = b">x</failure></testcase>` : `<testcase ${attrs}/>`;
  });
  const xml = `<testsuites><testsuite name="pytest">${cases.join("")}<testcase name="open"${" =".repeat(5_000)}></testsuite></testsuites>`;
  const started = performance.now();
  const report = readJunit(xml);
  const took = performance.now() - started;
  assert.ok(took < 1000, `read in ${took.toFixed(0)} ms`);
  assert.equal(report?.failed.length, 6_667);
  assert.equal(report?.passed.length, 13_333);
  assert.deepEqual(report?.failed.slice(0, 3), ["tests.test_big::test_0", "tests.test_big::test_10002", "tests.test_big::test_10005"]);
  assert.deepEqual(report?.passed.slice(0, 3), ["tests.test_big::test_1", "tests.test_big::test_10", "tests.test_big::test_100"]);
});

test("held: no base test breaks and a changed line ran; every run goes through the sandbox, and nothing is left behind", async (t) => {
  const run = setup(t, { junitB: GREEN_A, coverage: coverage([1, 2]) });
  const before = readdirSync(run.context.worktree, { recursive: true });
  const outcome = await compare(run);
  assert.equal(outcome.verdict, "held");
  assert.match(outcome.notes, /ran 1 of its 1 changed library line\. 1 base test already failed on the base and was left out\./);
  assert.deepEqual(run.calls.map(({ kind, run: which }) => `${kind} ${which}`), ["proof A", "pytest A", "proof B", "pytest B"]);
  const folder = join(run.scratch, `${run.context.attemptId}-behaviour`);
  const [proofA, pytestA, , pytestB] = run.calls;
  assert.deepEqual(proofA?.inside.slice(1), ["-I", "-B", "-c", IMPORT_PROOF, join(folder, "base"), "library"]);
  assert.deepEqual(pytestA?.inside.slice(1, 6), ["-I", "-B", join(run.root, "crew", "scripts", "verify", "base_tests.py"), join(folder, "base"), "--"]);
  assert.deepEqual(pytestB?.inside.slice(4, 8), [run.context.worktree, "/tmp/coveragerc", "/tmp/coverage.json", "--"]);
  for (const flag of ["-p", "no:cacheprovider", "-o", "addopts=", "--import-mode=importlib", "--junitxml=/tmp/junit-b.xml", join(folder, "base", "tests")]) {
    assert.ok(pytestB?.inside.includes(flag), `run B passes ${flag}`);
  }
  for (const { command } of run.calls) {
    assert.equal(command.command, join(run.root, "sandbox.sh"));
    assert.ok(command.args.includes("PYTHONDONTWRITEBYTECODE=1"));
    assert.ok(command.args.includes(`NIGHTCREW_ATTEMPT_ID=${run.context.attemptId}`));
    assert.deepEqual(command.args.slice(0, 4), ["--work", run.context.worktree, "--tmp", join(folder, "tmp")]);
  }
  assert.equal(pytestB?.command.timeoutMs, 600_000, "a pytest run gets the pytest check's time");
  assert.equal(existsSync(folder), false, "the scratch folder is removed");
  assert.deepEqual(readdirSync(run.context.worktree, { recursive: true }), before, "nothing is written into the worktree");
});

test("the coverage config keeps its data and report in the temp folder and measures only the changed library files", async (t) => {
  const run = setup(t, { junitB: GREEN_A, coverage: coverage([2]) });
  let config = "";
  const original = run.context.run;
  run.context = {
    ...run.context,
    run: async (command) => {
      const tmp = command.args[command.args.indexOf("--tmp") + 1] ?? "";
      if (existsSync(join(tmp, "coveragerc"))) config = readFileSync(join(tmp, "coveragerc"), "utf8");
      return original(command);
    },
  };
  assert.equal((await compare(run)).verdict, "held");
  assert.equal(config, `[run]\ndata_file = /tmp/coverage.data\ninclude =\n    ${join(run.context.worktree, FILE)}\n`);
});

test("broken: a test that passed on the base fails on the change; at most 5 filtered ids, never test output", async (t) => {
  const ids = Array.from({ length: 7 }, (_, index) => `tests.test_core::test_${index}[a<b>]`);
  const junitA = junit([...ids.map((id) => [id, "pass"] as const), ["tests.test_core::test_red", "fail"]]);
  const junitB = junit([...ids.map((id, index) => [id, index % 2 === 0 ? "fail" : "error"] as const), ["tests.test_core::test_red", "fail"]]);
  const run = setup(t, { junitA, junitB, coverage: coverage([2]), exitA: 1, exitB: 1 });
  const outcome = await compare(run);
  assert.equal(outcome.verdict, "broken");
  assert.deepEqual(outcome.failedTests, [0, 1, 2, 3, 4].map((index) => `tests.test_core::test_${index}[ab]`));
  assert.match(outcome.notes, /^7 base tests that passed on the base fail on the change: tests\.test_core::test_0\[ab\], .*test_4\[ab\] and 2 more\. 1 base test already failed/);
  assert.doesNotMatch(outcome.notes, /output|planted|trace|boom/);
});

test("a test that was already red on the base is left out and counted", async (t) => {
  const junitB = junit([["tests.test_core::test_value", "pass"], ["tests.test_core::test_other", "pass"], ["tests.test_core::test_red", "error"]]);
  const outcome = await compare(setup(t, { junitB, coverage: coverage([2]) }));
  assert.equal(outcome.verdict, "held");
  assert.match(outcome.notes, /1 base test already failed on the base and was left out/);
});

test("not covered: nothing breaks but no changed line ran; or no library file changed at all, said which", async (t) => {
  const run = setup(t, { junitB: GREEN_A, coverage: coverage([1]) });
  const outcome = await compare(run);
  assert.equal(outcome.verdict, "not_covered");
  assert.match(outcome.notes, /ran none of its 1 changed library line/);
  const empty = await compare(setup(t, { junitB: GREEN_A, coverage: JSON.stringify({ files: {} }) }));
  assert.equal(empty.verdict, "not_covered", "a run that measured nothing ran no changed line");

  const tests = setup(t);
  tests.files = ["tests/test_core.py"];
  assert.deepEqual(await compare(tests), { verdict: "not_covered", notes: "no library code changed: the change touches only tests", noLibraryChange: true });
  assert.deepEqual(tests.calls, [], "nothing runs for a change without library code");
  const docs = setup(t);
  docs.files = ["docs/index.rst", "README.md"];
  assert.equal((await compare(docs)).notes, "no library code changed: the change touches only docs");
});

test("not run: the import proof of run B points outside the worktree, or run A's outside the base tree", async (t) => {
  const run = setup(t, { proofB: "/elsewhere/library/__init__.py", junitB: GREEN_A, coverage: coverage([2]) });
  const outcome = await compare(run);
  assert.equal(outcome.verdict, "not_run");
  assert.equal(outcome.notes, "run B did not import library from the worktree, so its result would prove nothing");
  assert.deepEqual(run.calls.map(({ kind, run: which }) => `${kind} ${which}`), ["proof A", "pytest A", "proof B"], "run B never starts");
  const wrongBase = setup(t, { proofA: join(run.root, "worktrees", "x", "library", "__init__.py") });
  assert.match((await compare(wrongBase)).notes, /^run A did not import library from the base tree/);
});

test("not run: a timeout, run A that collects nothing, unreadable reports and a refusing sandbox; never held", async (t) => {
  const cases: [Plan, RegExp][] = [
    [{ timeout: "B", junitB: GREEN_A, coverage: coverage([2]) }, /^run B timed out after 600 s$/],
    [{ timeout: "A" }, /^run A timed out after 600 s$/],
    [{ exitA: 2 }, /^run A ended with pytest exit 2, so the base's tests did not run on the base$/],
    [{ exitA: 5 }, /^run A ended with pytest exit 5/],
    [{ junitA: junit([]) }, /^run A ran no test on the base$/],
    [{ junitA: "<html>" }, /^run A left no readable JUnit report$/],
    [{ coverage: coverage([2]) }, /^run B left no readable JUnit report$/],
    [{ junitB: GREEN_A, coverage: "{not json" }, /^run B left no readable coverage report$/],
    [{ junitB: GREEN_A }, /^run B left no readable coverage report$/],
    [{ refuse: true }, /^the sandbox refused the behaviour check$/],
  ];
  for (const [plan, notes] of cases) {
    const run = setup(t, plan);
    const outcome = await compare(run);
    assert.equal(outcome.verdict, "not_run", JSON.stringify(plan));
    assert.match(outcome.notes, notes);
    assert.equal(existsSync(join(run.scratch, `${run.context.attemptId}-behaviour`)), false);
  }
});

test("run B stopped on collection errors: a base test it never reached counts as broken", async (t) => {
  const junitB = junit([["tests.test_core::test_red", "fail"]]);
  const outcome = await compare(setup(t, { junitB, exitB: 2, coverage: coverage([]) }));
  assert.equal(outcome.verdict, "broken");
  assert.deepEqual(outcome.failedTests, ["tests.test_core::test_other", "tests.test_core::test_value"]);
});

test("run A is kept per base commit for the night and reused by a later attempt and after a restart", async (t) => {
  const root = tempFolder(t, "reuse");
  const database = join(root, "crew.sqlite");
  let store = openStore(database);
  const first = setup(t, { junitB: GREEN_A, coverage: coverage([2]) }, root);
  assert.equal((await compare(first, memoryOf(store))).verdict, "held");
  assert.deepEqual(store.baseTestRuns.find(RUN_ID, BASE_SHA), {
    baseSha: BASE_SHA,
    passed: ["tests.test_core::test_other", "tests.test_core::test_value"],
    failed: ["tests.test_core::test_red"],
    at: AT,
  });
  const second = setup(t, { junitA: "<never read>", junitB: GREEN_A, coverage: coverage([2]) }, root);
  const again = await compare(second, memoryOf(store));
  assert.equal(again.verdict, "held");
  assert.match(again.notes, /Run A on the base was reused from earlier tonight\./);
  assert.deepEqual(second.calls.map(({ kind, run: which }) => `${kind} ${which}`), ["proof B", "pytest B"], "one pytest run, not two");
  store.close();

  store = openStore(database);
  t.after(() => store.close());
  const restarted = setup(t, { junitA: "<never read>", junitB: junit([["tests.test_core::test_value", "fail"]]), exitB: 1, coverage: coverage([2]) }, root);
  const outcome = await compare(restarted, memoryOf(store));
  assert.equal(outcome.verdict, "broken", "the saved run A is compared with a new run B after a restart");
  assert.deepEqual(restarted.calls.map(({ kind, run: which }) => `${kind} ${which}`), ["proof B", "pytest B"]);
  assert.equal(store.baseTestRuns.find("another-night", BASE_SHA), undefined, "another night runs the base again");
});
