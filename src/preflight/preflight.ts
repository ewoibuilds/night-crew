import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CodeHost, QualityGate } from "../adapters/types.js";
import { executableProblem } from "../config/env.js";
import { isWithin, unsafeWorkspace, type HostPaths } from "../config/host.js";
import type { CrewLimits } from "../config/limits.js";
import { FatalError } from "../domain/stop-reasons.js";
import { judgeMachine, readMachine, type MachineFacts } from "../doctor/machine.js";
import { webhookProblem, type Webhooks } from "../notify/slack.js";
import type { CrewFolders } from "../omega/services.js";
import { voiceModelWarning } from "../report/kokoro.js";
import type { Mask } from "../runlog/mask.js";
import { limitText } from "../util/limit-text.js";

export const BWRAP = "/usr/bin/bwrap";
export const TIMEDATECTL = "/usr/bin/timedatectl";
export const REBOOT_REQUIRED = "/var/run/reboot-required";
/** What `scripts/sandbox.sh` exits with when it refuses a call. */
const SANDBOX_REFUSED = 125;
const COMMAND_TIMEOUT_MS = 60_000;
const MAX_REASON_BYTES = 512;
const SMOKE_OUTPUT = "night-crew-smoke";

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Starts a program by its absolute path, with exactly the environment given. */
export type Exec = (command: string, args: readonly string[], env: Readonly<Record<string, string>>) => Promise<ExecResult>;

export const spawnExec: Exec = (command, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { env: { ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: COMMAND_TIMEOUT_MS });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });

export interface PreflightCheck {
  readonly name: string;
  /** The reason the check failed, or undefined when it passed. A throw is a failure with the error's message. */
  readonly run: () => Promise<string | undefined>;
  /**
   * A failure is only a warning, and the night still starts. `"unless_fatal"`: a check of an outside service on a
   * continued night, which warns unless the service refused the crew's credential (or another fatal error).
   */
  readonly warnOnly?: boolean | "unless_fatal";
}

/** The end of the warning of an outside service on a continued night. */
export const CONTINUED_WARNING = "the continued night starts all the same and waits for the service";

export interface PreflightOutcome {
  /** One `<check>: <reason>` line for each failed check. Any problem stops the night before it starts. */
  readonly problems: readonly string[];
  readonly warnings: readonly string[];
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs every check in order, so that one start names every problem at once. Reasons are masked and cut short. */
export async function runPreflight(checks: readonly PreflightCheck[], mask: Mask): Promise<PreflightOutcome> {
  const problems: string[] = [];
  const warnings: string[] = [];
  for (const check of checks) {
    let reason: string | undefined;
    let fatal = false;
    try {
      reason = await check.run();
    } catch (error) {
      reason = errorText(error);
      fatal = error instanceof FatalError;
    }
    if (reason === undefined) continue;
    const line = `${check.name}: ${limitText(mask(reason).trim(), MAX_REASON_BYTES)}`;
    if (check.warnOnly === "unless_fatal" && !fatal) warnings.push(`${line} (${CONTINUED_WARNING})`);
    else (check.warnOnly === true ? warnings : problems).push(line);
  }
  return { problems, warnings };
}

/** The fork clone, as the preflight sees it. `GitWorktrees` is one. */
export interface ClonePreflight {
  cloneProblem(): Promise<string | undefined>;
  fetchMain(): Promise<string>;
}

export interface PreflightOptions {
  readonly host: HostPaths;
  /** NIGHTCREW_GIT. */
  readonly git: string;
  readonly folders: CrewFolders;
  readonly limits: CrewLimits;
  /** `scripts/sandbox.sh`. */
  readonly sandbox: string;
  /** The smoke run gets a fresh folder here. Never inside a worktree. */
  readonly scratch: string;
  /** The Tirion provider profiles the Fixer and the Reviewer use. */
  readonly providerProfiles: readonly string[];
  /**
   * The provider profile of the model the start probe found unreachable. Its check only warns: a lost sign-in begins an
   * outage and the night waits for the model, as it does mid-night. Every other profile's check is still a problem.
   */
  readonly unreachableProfile?: string;
  /**
   * A run of the same night is open in the state: this start continues it. The checks of GitHub, the clone and SonarQube
   * then only warn, so that a restart during an outage starts and the outage path waits, instead of failing every start
   * until systemd gives up. A refused credential is still a problem. A first start of a night keeps them strict.
   */
  readonly continuedNight?: boolean;
  /**
   * The crew's `voice/` folder, with the `SHA256SUMS` of the Kokoro model files. The voice is optional: its check only
   * warns, and only when the model files are there and do not match, so the night uses flite.
   */
  readonly voiceScripts?: string;
  readonly clone: ClonePreflight;
  readonly codeHost: Pick<CodeHost, "mainHead">;
  readonly gate: Pick<QualityGate, "read">;
  /** Why Slack cannot be reached, or undefined. Only a warning: the outbox keeps every message until it can. */
  readonly slack: () => Promise<string | undefined>;
  readonly exec?: Exec;
  /** Tests only: stand-ins for the host's own programs, files and facts. */
  readonly system?: {
    readonly bwrap?: string;
    readonly timedatectl?: string;
    readonly rebootRequired?: string;
    readonly machine?: () => MachineFacts;
  };
}

const joined = (reasons: readonly string[]): string | undefined => (reasons.length === 0 ? undefined : reasons.join("; "));

const VENV_PROGRAMS = { py310: ["python"], py314: ["python"], verify: ["python", "ruff", "bandit", "griffe"] } as const;

function programsProblem(programs: readonly (readonly [string, string])[]): string | undefined {
  return joined(
    programs.flatMap(([label, path]) => {
      const problem = executableProblem(path);
      return problem === undefined ? [] : [`${label} (${path}) ${problem}`];
    }),
  );
}

/** Each venv has its programs, and its python is a link into uv's Python builds, which the sandbox binds read-only. */
function venvsProblem(host: HostPaths): string | undefined {
  const reasons: string[] = [];
  const uvPython = existsSync(host.uvPython) ? realpathSync(host.uvPython) : host.uvPython;
  for (const [name, programs] of Object.entries(VENV_PROGRAMS) as [keyof HostPaths["venvs"], readonly string[]][]) {
    const venv = host.venvs[name];
    const missing = programsProblem(programs.map((program) => [`${name} ${program}`, join(venv, "bin", program)] as const));
    if (missing !== undefined) {
      reasons.push(missing);
      continue;
    }
    const interpreter = realpathSync(join(venv, "bin", "python"));
    if (!isWithin(interpreter, uvPython)) reasons.push(`${name} python is ${interpreter}, outside ${host.uvPython}`);
  }
  return joined(reasons);
}

function limitsProblem({ nightWindowMs, perNight }: CrewLimits): string | undefined {
  const reasons = Object.entries(perNight).flatMap(([name, value]) => (value > 0 ? [] : [`the limit of ${name} is ${value}`]));
  if (!(nightWindowMs > 0)) reasons.unshift(`the night window is ${nightWindowMs} ms`);
  return joined(reasons);
}

/** The checks a night needs before it starts, cheapest first. Nothing here changes the fork, GitHub or SonarQube. */
export function preflightChecks(options: PreflightOptions): PreflightCheck[] {
  const { host, folders, system = {}, exec = spawnExec } = options;
  const bwrap = system.bwrap ?? BWRAP;
  let head: Promise<string> | undefined;
  const mainHead = (): Promise<string> => (head ??= options.codeHost.mainHead());

  const smokeRun = async (): Promise<string | undefined> => {
    const folder = join(options.scratch, "preflight");
    const work = join(folder, "work");
    const tmp = join(folder, "tmp");
    rmSync(folder, { recursive: true, force: true });
    for (const path of [work, tmp]) mkdirSync(path, { recursive: true, mode: 0o700 });
    try {
      const reasons: string[] = [];
      for (const [name, venv] of Object.entries(host.venvs)) {
        const python = join(venv, "bin", "python");
        const args = ["--work", work, "--tmp", tmp, "--ro", venv, "--ro", host.uvPython, "--", python, "-c", `print("${SMOKE_OUTPUT}")`];
        const ran = await exec(options.sandbox, args, { HOME: host.home, LANG: "C.UTF-8" });
        if (ran.exitCode === SANDBOX_REFUSED) reasons.push(`the sandbox refused the ${name} python: ${ran.stderr.trim()}`);
        else if (ran.exitCode !== 0 || ran.stdout.trim() !== SMOKE_OUTPUT) {
          reasons.push(`the ${name} python did not run in the sandbox (exit ${ran.exitCode}): ${ran.stderr.trim()}`);
        }
      }
      return joined(reasons);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };

  const tirion = async (profiles: readonly string[]): Promise<string | undefined> => {
    const env = { PATH: host.childPath, HOME: host.home, LANG: "C.UTF-8", TIRION_HOME: host.tirionHome };
    const reasons: string[] = [];
    for (const profile of new Set(profiles)) {
      const ran = await exec(host.tirion, ["providers", "show", profile, "--json"], env);
      let configured: unknown;
      try {
        configured = (JSON.parse(ran.stdout) as { data?: { configured?: unknown } } | null)?.data?.configured;
      } catch {
        configured = undefined;
      }
      if (ran.exitCode !== 0 || configured !== true) {
        reasons.push(`the provider profile ${profile} is not ready (exit ${ran.exitCode}, configured: ${String(configured)}): ${ran.stderr.trim()}`);
      }
    }
    return joined(reasons);
  };
  const { unreachableProfile } = options;
  const tirionChecks: PreflightCheck[] = [{ name: "tirion", run: () => tirion(options.providerProfiles.filter((profile) => profile !== unreachableProfile)) }];
  if (unreachableProfile !== undefined && options.providerProfiles.includes(unreachableProfile)) {
    tirionChecks.push({ name: "tirion", run: () => tirion([unreachableProfile]), warnOnly: true });
  }
  const outside = options.continuedNight === true ? { warnOnly: "unless_fatal" as const } : {};

  return [
    { name: "machine", run: async () => joined(judgeMachine((system.machine ?? (() => readMachine(folders.state)))())) },
    { name: "limits", run: async () => limitsProblem(options.limits) },
    { name: "worktrees", run: async () => unsafeWorkspace(folders.worktrees, host) },
    {
      name: "programs",
      run: async () =>
        programsProblem([
          ["tirion", host.tirion],
          ["git", options.git],
          ["gitleaks", host.gitleaks],
          ["sandbox.sh", options.sandbox],
          ["bwrap", bwrap],
        ]),
    },
    { name: "venvs", run: async () => venvsProblem(host) },
    { name: "reboot", run: async () => (existsSync(system.rebootRequired ?? REBOOT_REQUIRED) ? "a reboot is pending" : undefined) },
    {
      name: "clock",
      run: async () => {
        const ran = await exec(system.timedatectl ?? TIMEDATECTL, ["show", "-p", "NTPSynchronized", "--value"], { PATH: "/usr/bin:/bin", LANG: "C" });
        return ran.exitCode === 0 && ran.stdout.trim() === "yes" ? undefined : `the clock is not synced by NTP: ${(ran.stdout + ran.stderr).trim()}`;
      },
    },
    { name: "sandbox", run: smokeRun },
    ...tirionChecks,
    { name: "github", run: async () => ((await mainHead()) === "" ? "GitHub named no head for main" : undefined), ...outside },
    {
      name: "clone",
      ...outside,
      run: async () => {
        const problem = await options.clone.cloneProblem();
        if (problem !== undefined) return problem;
        const [fetched, expected] = [await options.clone.fetchMain(), await mainHead()];
        return fetched === expected ? undefined : `the clone fetched main at ${fetched}, but GitHub's main is at ${expected}`;
      },
    },
    {
      name: "sonarqube",
      ...outside,
      run: async () => {
        await options.gate.read({ sha: await mainHead() });
        return undefined;
      },
    },
    { name: "slack", run: options.slack, warnOnly: true },
    ...(options.voiceScripts === undefined ? [] : [voiceCheck(host, options.voiceScripts)]),
  ];
}

function voiceCheck(host: HostPaths, scripts: string): PreflightCheck {
  const { venv, models } = host.voice;
  return { name: "voice", run: async () => voiceModelWarning({ python: join(venv, "bin", "python"), models, scripts }), warnOnly: true };
}

/** Every webhook that is set has the right form, and Slack's host name resolves. Nothing is sent. */
export async function slackProblem(webhooks: Webhooks, resolve: (host: string) => Promise<unknown> = lookup): Promise<string | undefined> {
  const urls = Object.entries(webhooks).filter(([, url]) => url !== undefined) as [string, string][];
  if (urls.length === 0) return "no Slack webhook is set";
  const malformed = urls.flatMap(([route, url]) => {
    const problem = webhookProblem(url);
    return problem === undefined ? [] : [`the ${route} webhook ${problem}`];
  });
  if (malformed.length > 0) return joined(malformed);
  for (const host of new Set(urls.map(([, url]) => new URL(url).hostname))) {
    try {
      await resolve(host);
    } catch (error) {
      return `${host} cannot be resolved: ${errorText(error)}`;
    }
  }
  return undefined;
}
