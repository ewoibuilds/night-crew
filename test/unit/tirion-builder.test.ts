import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TirionBuilder } from "../../src/adapters/tirion-builder.js";
import { TIRION_ENV_NAMES } from "../../src/adapters/tirion-process.js";
import { judgeRun } from "../../src/adapters/tirion-result.js";
import { unsafeWorkspace } from "../../src/config/host.js";
import { FIXER_TIRION_LIMITS } from "../../src/config/limits.js";
import { FIXER_MODEL } from "../../src/config/models.js";
import { FatalError } from "../../src/domain/stop-reasons.js";
import { deniedCall, stubTirion, tirionResult, wireEvent } from "../support/stub-tirion.js";

/**
 * Names the child gets from below the crew, never from its environment: the stub's own shell sets the first four,
 * Omega's sandbox gives each command a private temp folder and its reap token, and Node passes NODE_V8_COVERAGE
 * to children only while coverage is measured, as the test runner does.
 */
const NOT_FROM_THE_CREW = new Set(["PWD", "SHLVL", "_", "OLDPWD", "TMPDIR", "TMP", "TEMP", "_OMEGA_SBX_REAP_ID", "NODE_V8_COVERAGE"]);

const SECRETS = {
  NIGHTCREW_GITHUB_TOKEN: "ghp_secret_value_of_the_test_0123456789",
  NIGHTCREW_SONAR_TOKEN: "squ_secret_value_of_the_test_0123456789",
  NIGHTCREW_GIT_TOKEN: "git_secret_value_of_the_test_0123456789",
  SLACK_WEBHOOK_CRITICAL: "https://hooks.slack.com/services/T000/B000/secret",
  ANTHROPIC_API_KEY: "not-a-real-key-only-for-this-test-0123456789",
};

test("the Fixer's environment holds the allow-list and nothing else, whatever the crew holds", async (t) => {
  for (const [name, value] of Object.entries(SECRETS)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  const context = stub.context();
  stub.next(0, tirionResult(0, "success"));
  await builder.fix(context, "the brief");
  const env = stub.env();
  assert.deepEqual(Object.keys(env).filter((name) => !NOT_FROM_THE_CREW.has(name)).sort(), [...TIRION_ENV_NAMES].sort());
  assert.equal("NODE_V8_COVERAGE" in env, process.env["NODE_V8_COVERAGE"] !== undefined, "only while coverage is measured");
  assert.notEqual(env["TMPDIR"], process.env["TMPDIR"] ?? "/tmp", "the temp folder is the sandbox's own");
  assert.deepEqual(
    { PATH: env["PATH"], HOME: env["HOME"], LANG: env["LANG"], NIGHTCREW_ATTEMPT_ID: env["NIGHTCREW_ATTEMPT_ID"], TIRION_HOME: env["TIRION_HOME"] },
    {
      PATH: `${stub.host.binDir}:/usr/local/bin:/usr/bin:/bin`,
      HOME: stub.host.home,
      LANG: "C.UTF-8",
      NIGHTCREW_ATTEMPT_ID: context.attemptId,
      TIRION_HOME: join(stub.host.home, ".tirion"),
    },
  );
  const text = JSON.stringify(env);
  for (const value of Object.values(SECRETS)) assert.ok(!text.includes(value), "a secret reached the child");
});

test("the Fixer runs in the attempt worktree with the brief on stdin, the model from config and the limits", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  const context = stub.context();
  stub.next(0, tirionResult(0, "success"));
  await builder.fix(context, "fix the issue\nsecond line");
  assert.equal(stub.cwd(), context.worktree);
  assert.equal(stub.stdin(), "fix the issue\nsecond line");
  const args = stub.args().join(" ");
  assert.match(args, new RegExp(`--cd ${context.worktree} `));
  assert.match(args, new RegExp(`--max-model-requests ${FIXER_TIRION_LIMITS.maxModelRequests} --no-subagents`));
  assert.match(args, /--build-provider-profile claude-plan --build-base-model claude-opus-5-5 --reasoning-effort high/);
  assert.deepEqual(FIXER_MODEL, { providerProfile: "claude-plan", model: "claude-opus-5-5", effort: "high" });
  const resultFile = stub.args()[stub.args().indexOf("--result-file") + 1] ?? "";
  assert.equal(resultFile, join(stub.resultFolder, `${context.attemptId}-fix-1.json`));
  assert.ok(!resultFile.startsWith(context.worktree), "the result file lies outside the worktree");
});

test("the Builder reads the result file's text, so a real success stays a success", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  stub.next(0, tirionResult(0, "success"));
  const result = await builder.fix(stub.context(), "brief");
  assert.deepEqual([result.exitCode, result.classification, result.sessionId, result.tokens], [0, "success", "session-1", 15]);
});

const CASES: [number, string, string][] = [
  [0, "success", "continue"],
  [1, "failure", "count_attempt"],
  [2, "failure", "fatal"],
  [3, "failure", "fatal"],
  [75, "connection_lost", "retry_once"],
  [130, "cancelled", "count_attempt"],
  [143, "cancelled", "count_attempt"],
  [1, "permission_fail", "park_denied"],
  [1, "budget_cap", "hold_fixer_runs"],
];

for (const [exitCode, classification, action] of CASES) {
  test(`Tirion exit ${exitCode} with ${classification} is read as ${action}`, async (t) => {
    const stub = stubTirion(t);
    const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
    stub.next(exitCode, tirionResult(exitCode, classification));
    const result = await builder.fix(stub.context(), "brief");
    assert.deepEqual([result.exitCode, result.classification], [exitCode, classification]);
    assert.equal(judgeRun(result, { crewStopped: false }).action, action);
  });
}

test("the Builder reads Tirion's permission and tool counts from the result file", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  stub.next(
    1,
    tirionResult(1, "permission_fail", {
      incomplete: { reason: "fail_on_ask", had_tool_successes: true },
      tools: { calls: 1, successes: 1, errors: 0, denials: 0 },
      permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 2 },
      model_steps: 1,
    }),
  );
  const result = await builder.fix(stub.context(), "brief");
  assert.deepEqual([result.permissionsDenied, result.toolCalls, result.toolSuccesses], [2, 1, 1]);
  assert.match(judgeRun(result, { crewStopped: false }).reason, /denied 2, tool calls 1, tool successes 1/);
});

test("the stream is kept beside the result file, mode 600, without deltas, and its denied asks are read", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  const context = stub.context();
  stub.next(1, tirionResult(1, "permission_fail", { permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 2 } }));
  stub.stream(
    wireEvent("stream_header", { schema_version: 1 }) +
      wireEvent("text_delta", { text: "<!channel> hello" }) +
      wireEvent("reasoning_delta", { text: "thinking" }) +
      deniedCall("c1", "shell", { command: "git status --short" }) +
      deniedCall("c2", "shell", { command: `cp ${context.worktree}/library/core.py /tmp/x`, sandbox_write_paths: ["/tmp/x"] }),
  );
  const result = await builder.fix(context, "brief");
  assert.deepEqual(result.deniedAsks, { lines: ["shell: git status --short", "shell: cp library/core.py <outside>"], total: 2 });
  assert.match(judgeRun(result, { crewStopped: false }).reason, /; asked: shell: git status --short; shell: cp library\/core\.py <outside>$/);
  const file = join(stub.resultFolder, `${context.attemptId}-fix-1.jsonl`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const kept = readFileSync(file, "utf8");
  assert.doesNotMatch(kept, /text_delta|reasoning_delta|channel|thinking/);
  assert.match(kept, /stream_header[\s\S]*approval_denied[\s\S]*permission_effect_settled/);
  assert.ok(!stub.args().some((arg) => arg.endsWith(".jsonl")), "the stream is stdout, not an argument");
});

test("a run without a stream, or one with no denied ask, says the asks were not recorded", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  stub.next(1, tirionResult(1, "permission_fail"));
  const result = await builder.fix(stub.context(), "brief");
  assert.equal(result.deniedAsks, undefined);
  assert.match(judgeRun(result, { crewStopped: false }).reason, /; the asks were not recorded$/);
});

for (const [exitCode, classification, action] of [[1, "permission_fail", "park_denied"], [0, "success", "continue"]] as const) {
  test(`an over-long stream is cut at the cap, and a run with ${classification} is still judged ${action} by its result file`, async (t) => {
    const stub = stubTirion(t);
    const cap = 8 * 1024;
    const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder, streamBytes: cap });
    const context = stub.context();
    stub.next(exitCode, tirionResult(exitCode, classification));
    const filler = wireEvent("tool_call_started", { call_id: "c", name: "read_file", arguments: { path: "x".repeat(200) } }).repeat(2_000);
    stub.stream(filler + (exitCode === 0 ? "" : deniedCall("c9", "shell", { command: "uv run pytest" })));
    const result = await builder.fix(context, "brief");
    const file = join(stub.resultFolder, `${context.attemptId}-fix-1.jsonl`);
    assert.ok(statSync(file).size <= cap + 300, `${statSync(file).size} bytes`);
    assert.match(readFileSync(file, "utf8"), /bytes of stdout omitted here/);
    assert.equal(judgeRun(result, { crewStopped: false }).action, action);
    if (exitCode !== 0) assert.deepEqual(result.deniedAsks?.lines, ["shell: uv run pytest"], "a denial in the kept tail is still read");
  });
}

test("a missing, broken or stale result file is never a success", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  stub.next(0);
  assert.equal((await builder.fix(stub.context(), "brief")).exitCode, 1, "missing");
  stub.next(0, '{"exit_code": 0, "exit_classification": "succ');
  assert.equal((await builder.fix(stub.context(), "brief")).exitCode, 1, "broken");
  const context = stub.context();
  mkdirSync(stub.resultFolder, { recursive: true });
  writeFileSync(join(stub.resultFolder, `${context.attemptId}-fix-1.json`), JSON.stringify(tirionResult(0, "success")));
  stub.next(0);
  assert.equal((await builder.fix(context, "brief")).exitCode, 1, "a file left from before is removed first");
});

test("the home folder, or a folder that holds the program folder, is never a Tirion workspace", async (t) => {
  const stub = stubTirion(t);
  const builder = new TirionBuilder({ host: stub.host, resultFolder: stub.resultFolder });
  stub.next(0, tirionResult(0, "success"));
  for (const folder of [stub.host.home, stub.root, join(stub.host.home, ".local")]) {
    const context = { ...stub.context(), worktree: folder };
    await assert.rejects(builder.fix(context, "brief"), FatalError);
  }
  assert.equal(stub.ran(), false);
  assert.equal(unsafeWorkspace(join(stub.host.home, "night-crew", "worktrees", "x"), stub.host), undefined, "inside the home folder is safe");
  assert.match(unsafeWorkspace("relative/path", stub.host) ?? "", /absolute/);
  assert.equal(existsSync(join(stub.host.home, ".tirion")), false, "nothing is written into Tirion's home by the crew");
});
