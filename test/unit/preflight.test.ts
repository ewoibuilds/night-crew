import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { hostPaths, type HostPaths } from "../../src/config/host.js";
import { DEFAULT_LIMITS } from "../../src/config/limits.js";
import { FIXER_MODEL } from "../../src/config/models.js";
import type { MachineFacts } from "../../src/doctor/machine.js";
import { CredentialError } from "../../src/adapters/ask.js";
import { CONTINUED_WARNING, preflightChecks, runPreflight, slackProblem, type Exec, type ExecResult, type PreflightOptions } from "../../src/preflight/preflight.js";
import { createMask } from "../../src/runlog/mask.js";
import { tempFolder } from "../support/files.js";
import { voiceFiles } from "../support/voice-models.js";

const SHA = "a".repeat(40);
const HEALTHY: MachineFacts = { platform: "linux", nodeVersion: "22.18.0", freeDisk: 10_000, availableMemory: 4_000 };

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

interface Place {
  readonly root: string;
  readonly host: HostPaths;
  readonly sandbox: string;
  readonly git: string;
  readonly calls: Call[];
  /** What each program answers, by its path. */
  readonly answers: Map<string, (args: readonly string[]) => ExecResult>;
}

function program(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
}

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

/** A run host in a temp folder, laid out by the default host paths, with every program a stub. */
function healthyHost(t: TestContext): Place {
  const root = tempFolder(t, "preflight");
  const host = hostPaths({ HOME: join(root, "home"), PATH: "/usr/bin:/bin" });
  const interpreter = join(host.uvPython, "cpython-3.10-linux", "bin", "python3.10");
  program(interpreter);
  for (const venv of Object.values(host.venvs)) {
    mkdirSync(join(venv, "bin"), { recursive: true });
    symlinkSync(interpreter, join(venv, "bin", "python"));
  }
  for (const tool of ["ruff", "bandit", "griffe"]) program(join(host.venvs.verify, "bin", tool));
  const sandbox = join(root, "crew", "scripts", "sandbox.sh");
  const git = join(root, "bin", "git");
  for (const path of [host.tirion, host.gitleaks, sandbox, git, join(root, "bin", "bwrap"), join(root, "bin", "timedatectl")]) program(path);
  const answers = new Map<string, (args: readonly string[]) => ExecResult>([
    [sandbox, () => ok("night-crew-smoke\n")],
    [host.tirion, () => ok(JSON.stringify({ ok: true, command: "providers.show", data: { name: "anthropic", configured: true } }))],
    [join(root, "bin", "timedatectl"), () => ok("yes\n")],
  ]);
  return { root, host, sandbox, git, calls: [], answers };
}

function optionsFor(place: Place, change: Partial<PreflightOptions> = {}): PreflightOptions {
  const { root, host, calls, answers } = place;
  const exec: Exec = async (command, args, env) => {
    calls.push({ command, args, env });
    const answer = answers.get(command);
    return answer === undefined ? { exitCode: 127, stdout: "", stderr: `no stub for ${command}` } : answer(args);
  };
  const crew = join(root, "crew");
  return {
    host,
    git: place.git,
    folders: { state: join(crew, "state"), runs: join(crew, "runs"), worktrees: join(crew, "worktrees") },
    limits: DEFAULT_LIMITS,
    sandbox: place.sandbox,
    scratch: join(crew, "state", "scratch"),
    providerProfiles: [FIXER_MODEL.providerProfile, FIXER_MODEL.providerProfile],
    clone: { cloneProblem: async () => undefined, fetchMain: async () => SHA },
    codeHost: { mainHead: async () => SHA },
    gate: { read: async () => undefined },
    slack: async () => undefined,
    exec,
    system: {
      bwrap: join(root, "bin", "bwrap"),
      timedatectl: join(root, "bin", "timedatectl"),
      rebootRequired: join(root, "reboot-required"),
      machine: () => HEALTHY,
    },
    ...change,
  };
}

const preflight = (options: PreflightOptions, secrets: readonly string[] = []) => runPreflight(preflightChecks(options), createMask(secrets));

test("a healthy host passes, and the smoke run starts each venv's python through the sandbox with only what it needs", async (t) => {
  const place = healthyHost(t);
  const options = optionsFor(place);
  assert.deepEqual(await preflight(options), { problems: [], warnings: [] });
  const smoke = place.calls.filter(({ command }) => command === place.sandbox);
  const { venvs, uvPython, home } = place.host;
  assert.deepEqual(
    smoke.map(({ args }) => args.slice(args.indexOf("--ro"), args.indexOf("--") + 2)),
    [venvs.py310, venvs.py314, venvs.verify].map((venv) => ["--ro", venv, "--ro", uvPython, "--", join(venv, "bin", "python")]),
  );
  for (const { env } of smoke) assert.deepEqual(env, { HOME: home, LANG: "C.UTF-8" });
  assert.equal(existsSync(join(options.scratch, "preflight")), false, "the smoke run's folder is removed");
  const tirion = place.calls.filter(({ command }) => command === place.host.tirion);
  assert.deepEqual(tirion.map(({ args }) => args), [["providers", "show", FIXER_MODEL.providerProfile, "--json"]], "each profile once");
  assert.deepEqual(Object.keys(tirion[0]?.env ?? {}).sort(), ["HOME", "LANG", "PATH", "TIRION_HOME"]);
});

test("the voice is optional: no voice venv passes, and model files that do not match give one warning, never a problem", async (t) => {
  const place = healthyHost(t);
  const files = voiceFiles(join(place.root, "crew"), "mismatch");
  const host: HostPaths = { ...place.host, voice: { ...place.host.voice, models: files.models } };
  assert.deepEqual(await preflight(optionsFor(place, { host, voiceScripts: files.scripts })), { problems: [], warnings: [] }, "no voice venv");
  program(join(host.voice.venv, "bin", "python"));
  const outcome = await preflight(optionsFor(place, { host, voiceScripts: files.scripts }));
  assert.deepEqual(outcome.problems, []);
  assert.deepEqual(outcome.warnings, ["voice: the Kokoro model files do not match voice/SHA256SUMS (kokoro-v1.0.int8.onnx, voices-v1.0.bin); the night uses flite for the morning briefing"]);
});

/** Each case breaks one thing on a healthy host. */
const BREAKS: readonly [string, (place: Place) => Partial<PreflightOptions> | void, RegExp][] = [
  ["machine", (place) => ({ system: { ...optionsFor(place).system, machine: () => ({ ...HEALTHY, freeDisk: 1 }) } }), /^machine: only 1 MiB of disk is free/],
  ["limits", () => ({ limits: { ...DEFAULT_LIMITS, perNight: { ...DEFAULT_LIMITS.perNight, merges: 0 } } }), /^limits: the limit of merges is 0$/],
  ["worktrees", (place) => ({ folders: { ...optionsFor(place).folders, worktrees: place.host.home } }), /^worktrees: .* is the home folder or holds it$/],
  ["programs", (place) => rmSync(place.host.tirion), /^programs: tirion \(.*\/tirion\) names no file$/],
  ["venvs", (place) => rmSync(join(place.host.venvs.verify, "bin", "griffe")), /^venvs: verify griffe \(.*\) names no file$/],
  [
    "venvs",
    (place) => {
      const outside = join(place.root, "elsewhere", "python3");
      program(outside);
      rmSync(join(place.host.venvs.py314, "bin", "python"));
      symlinkSync(outside, join(place.host.venvs.py314, "bin", "python"));
    },
    /^venvs: py314 python is .*\/elsewhere\/python3, outside /,
  ],
  ["reboot", (place) => writeFileSync(join(place.root, "reboot-required"), ""), /^reboot: a reboot is pending$/],
  ["clock", (place) => void place.answers.set(join(place.root, "bin", "timedatectl"), () => ok("no\n")), /^clock: the clock is not synced by NTP: no$/],
  [
    "sandbox",
    (place) => void place.answers.set(place.sandbox, () => ({ exitCode: 125, stdout: "", stderr: "sandbox.sh: --ro is the home folder or holds it" })),
    /^sandbox: the sandbox refused the py310 python: sandbox\.sh: --ro is the home folder/,
  ],
  [
    "tirion",
    (place) => void place.answers.set(place.host.tirion, () => ok(JSON.stringify({ data: { configured: false } }))),
    /^tirion: the provider profile claude-plan is not ready \(exit 0, configured: false\)/,
  ],
  ["clone", () => ({ clone: { cloneProblem: async () => "the clone has changes of its own: ?? x", fetchMain: async () => SHA } }), /^clone: the clone has changes/],
  ["clone", () => ({ clone: { cloneProblem: async () => undefined, fetchMain: async () => "b".repeat(40) } }), /^clone: the clone fetched main at b{40}, but GitHub's main is at a{40}$/],
  ["sonarqube", () => ({ gate: { read: async () => Promise.reject(new Error("No usable answer: 503")) } }), /^sonarqube: No usable answer: 503$/],
];

test("each broken part fails exactly its own check, named first", async (t) => {
  for (const [name, breakIt, expected] of BREAKS) {
    const place = healthyHost(t);
    const { problems, warnings } = await preflight(optionsFor(place, breakIt(place) ?? {}));
    assert.equal(problems.length, 1, `${name}: ${problems.join(" | ")}`);
    assert.match(problems[0] ?? "", expected);
    assert.deepEqual(warnings, []);
  }
});

test("when GitHub cannot be read, every check that needs its main names the error", async (t) => {
  const place = healthyHost(t);
  let asked = 0;
  const mainHead = async (): Promise<string> => {
    asked += 1;
    throw new Error("No usable answer about main: 502");
  };
  const { problems } = await preflight(optionsFor(place, { codeHost: { mainHead } }));
  assert.deepEqual(problems, ["github", "clone", "sonarqube"].map((check) => `${check}: No usable answer about main: 502`));
  assert.equal(asked, 1, "GitHub is asked once");
});

test("on a continued night GitHub, the clone and SonarQube only warn when they give no answer, but a refused credential is still a problem", async (t) => {
  const place = healthyHost(t);
  const mainHead = async (): Promise<string> => {
    throw new Error("No usable answer about main: connect ETIMEDOUT");
  };
  const strict = await preflight(optionsFor(place, { codeHost: { mainHead } }));
  assert.equal(strict.problems.length, 3, "a first start of a night stays strict");

  const continued = await preflight(optionsFor(place, { codeHost: { mainHead }, continuedNight: true }));
  assert.deepEqual(continued.problems, []);
  assert.deepEqual(
    continued.warnings,
    ["github", "clone", "sonarqube"].map((check) => `${check}: No usable answer about main: connect ETIMEDOUT (${CONTINUED_WARNING})`),
  );

  const refused = async (): Promise<string> => {
    throw new CredentialError({ variable: "NIGHTCREW_GITHUB_TOKEN", host: "api.github.com", method: "GET", path: "/repos/o/r", status: 401 });
  };
  const credential = await preflight(optionsFor(place, { codeHost: { mainHead: refused }, continuedNight: true }));
  assert.equal(credential.problems.length, 3);
  assert.match(credential.problems[0] ?? "", /^github: api\.github\.com refused NIGHTCREW_GITHUB_TOKEN/u);
  assert.deepEqual(credential.warnings, []);

  // Only the checks of outside services relax: a broken local part stays a problem.
  writeFileSync(join(place.root, "reboot-required"), "");
  const local = await preflight(optionsFor(place, { continuedNight: true }));
  assert.deepEqual(local.problems, ["reboot: a reboot is pending"]);
});

test("a Slack that cannot be reached only warns, and a reason never shows a secret", async (t) => {
  const place = healthyHost(t);
  const secret = "a-secret-token-value-that-must-not-show";
  place.answers.set(place.host.tirion, () => ({ exitCode: 1, stdout: "", stderr: `refused ${secret}` }));
  const { problems, warnings } = await preflight(optionsFor(place, { slack: async () => "hooks.slack.com cannot be resolved" }), [secret]);
  assert.deepEqual(warnings, ["slack: hooks.slack.com cannot be resolved"]);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /^tirion: .*refused \[masked\]$/);
});

test("the provider check of a model the start probe found out only warns, and every other profile is still checked", async (t) => {
  const place = healthyHost(t);
  place.answers.set(place.host.tirion, (args) => ok(JSON.stringify({ data: { configured: args[2] !== "claude-plan" } })));
  const out = await preflight(optionsFor(place, { unreachableProfile: "claude-plan" }));
  assert.deepEqual(out.problems, []);
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0] ?? "", /^tirion: the provider profile claude-plan is not ready \(exit 0, configured: false\)/);

  place.answers.set(place.host.tirion, () => ok(JSON.stringify({ data: { configured: false } })));
  const other = await preflight(optionsFor(place, { providerProfiles: ["claude-plan", "other-plan"], unreachableProfile: "claude-plan" }));
  assert.deepEqual(other.problems.length, 1);
  assert.match(other.problems[0] ?? "", /^tirion: the provider profile other-plan is not ready/);
  assert.equal(other.warnings.length, 1);

  const reachable = await preflight(optionsFor(place));
  assert.match(reachable.problems.join("\n"), /^tirion: the provider profile claude-plan is not ready/m, "without an outage the check is a problem");
  assert.deepEqual(reachable.warnings, []);
});

test("slackProblem checks the form of each webhook and that Slack's name resolves, and sends nothing", async () => {
  const url = ["https://hooks.", "slack.com/services/", "test-only/critical"].join("");
  const asked: string[] = [];
  const resolves = async (host: string): Promise<void> => void asked.push(host);
  assert.equal(await slackProblem({ critical: url, report: url }, resolves), undefined);
  assert.deepEqual(asked, ["hooks.slack.com"]);
  assert.equal(await slackProblem({}, resolves), "no Slack webhook is set");
  assert.match(String(await slackProblem({ critical: "https://example.invalid/hook" }, resolves)), /^the critical webhook /);
  const fails = async (): Promise<never> => Promise.reject(new Error("getaddrinfo EAI_AGAIN"));
  assert.equal(await slackProblem({ critical: url }, fails), "hooks.slack.com cannot be resolved: getaddrinfo EAI_AGAIN");
});
