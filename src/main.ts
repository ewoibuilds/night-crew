#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GitHub } from "./adapters/github.js";
import { RetryRelay } from "./adapters/http.js";
import { GitWorktrees } from "./adapters/git-worktrees.js";
import { SandboxedBehaviour } from "./adapters/sandboxed-behaviour.js";
import { SandboxedChecks } from "./adapters/sandboxed-checks.js";
import { SonarQube } from "./adapters/sonarqube.js";
import { TirionBuilder } from "./adapters/tirion-builder.js";
import { TirionModelProbe } from "./adapters/tirion-probe.js";
import { TirionPlanner } from "./adapters/tirion-planner.js";
import { TirionReviewer } from "./adapters/tirion-reviewer.js";
import type { CrewAdapters } from "./adapters/types.js";
import { runWatchdog } from "./agents/watchdog.js";
import { checkConfig, slackWebhooks } from "./config/env.js";
import { HostPathError, hostPaths, type HostPaths } from "./config/host.js";
import { DEFAULT_LIMITS } from "./config/limits.js";
import { FIXER_MODEL, REVIEWER_MODEL } from "./config/models.js";
import { disableTelemetry } from "./config/telemetry.js";
import { runCrew, stateFiles, type PreflightStart } from "./crew.js";
import type { CrewFolders } from "./omega/services.js";
import { preflightChecks, runPreflight, slackProblem, type PreflightOutcome } from "./preflight/preflight.js";
import { StopControl } from "./process/stop-control.js";
import { examine } from "./doctor/doctor.js";
import { STOP_EXIT_CODES } from "./domain/stop-reasons.js";
import { ownProcess, readBootId } from "./process/identity.js";
import { slackPreview } from "./notify/preview.js";
import { ROUTES } from "./notify/routes.js";
import { webhookProblem } from "./notify/slack.js";
import { Probe } from "./probe/probe.js";
import { nightToResume } from "./process/night-open.js";
import { linuxProcTable } from "./process/proc-table.js";
import { createMask } from "./runlog/mask.js";
import { verifyLog } from "./runlog/verify.js";
import { readEvents } from "./runlog/log-files.js";
import { dashboardOf, reportFiles, writeMorningReport } from "./report/morning-report.js";
import { DEFAULT_FFMPEG, makeVoiceNote, runProgram, type VoiceDeps } from "./report/voice.js";
import { kokoroSetupOf } from "./report/kokoro.js";
import { DRY_RUN_FOLDER, writeCrewDashboard } from "./report/crew-dashboard.js";
import { linkSettingsOf, type LinkSettings } from "./domain/links.js";
import { systemClock } from "./util/clock.js";
import { safePath } from "./util/safe-path.js";

const STATE_FOLDER = resolve("state");
const RUNS_FOLDER = resolve("runs");
const WORKTREES_FOLDER = resolve("worktrees");
const DRY_RUN = DRY_RUN_FOLDER;
const PROBLEM_FOUND = 1;
/** The crew's own scripts, beside `dist`: `sandbox.sh` and `verify/`. */
const SCRIPTS = fileURLToPath(new URL("../../scripts/", import.meta.url));
/** The crew's `voice/` folder, beside `dist`: `speak.py` and the `SHA256SUMS` of the Kokoro model files. */
const VOICE = fileURLToPath(new URL("../../voice/", import.meta.url));
/** The library's top-level package, whose public API must not change. */
const API_PACKAGE = "arrow";

function print(lines: readonly string[]): void {
  process.stdout.write(`${lines.join("\n")}\n`);
}

/** A dry run keeps its state, log and worktrees in folders of its own, and shares only the lock. */
const foldersFor = (dryRun: boolean): CrewFolders =>
  dryRun
    ? { state: join(STATE_FOLDER, DRY_RUN), runs: join(RUNS_FOLDER, DRY_RUN), worktrees: join(WORKTREES_FOLDER, DRY_RUN) }
    : { state: STATE_FOLDER, runs: RUNS_FOLDER, worktrees: WORKTREES_FOLDER };

/** `run` starts the night with the real services. `run --dry-run` stops it at the first push. */
async function run(): Promise<number> {
  const options = process.argv.slice(3);
  const dryRun = options.length === 1 && options[0] === `--${DRY_RUN}`;
  if (options.length > 0 && !dryRun) {
    print([`Usage: night-crew run [--${DRY_RUN}]. Nothing started.`]);
    return STOP_EXIT_CODES.preflight_failed;
  }
  const { config, secrets, problems } = checkConfig(process.env);
  if (problems.length > 0) {
    print(["Night Crew does not start. Fix these environment variables first:", ...problems.map((problem) => `  ${problem}`)]);
    return STOP_EXIT_CODES.preflight_failed;
  }
  let host: HostPaths;
  try {
    host = hostPaths(process.env);
  } catch (error) {
    if (!(error instanceof HostPathError)) throw error;
    print(["Night Crew does not start.", `  ${error.message}`]);
    return STOP_EXIT_CODES.preflight_failed;
  }
  const setting = (name: string): string => config[name] ?? "";
  const mask = createMask(secrets);
  const stop = new StopControl();
  const folders = foldersFor(dryRun);
  const clock = systemClock;
  const [repo, token, mainBranch, git] = ["NIGHTCREW_GITHUB_REPO", "NIGHTCREW_GITHUB_TOKEN", "NIGHTCREW_MAIN_BRANCH", "NIGHTCREW_GIT"].map(setting) as [string, string, string, string];
  // Each retry of a read is one line of the run log, once the crew has opened it.
  const httpRetries = new RetryRelay();
  const { onRetry, onLimited } = httpRetries;
  const sonar = new SonarQube({
    settings: { url: setting("NIGHTCREW_SONAR_URL"), project: setting("NIGHTCREW_SONAR_PROJECT"), token: setting("NIGHTCREW_SONAR_TOKEN") },
    clock,
    signal: stop.cancel,
    mask,
    onRetry,
    onLimited,
  });
  const github = new GitHub({ settings: { repo, token, mainBranch, git }, clock, signal: stop.cancel, mask, onRetry, onLimited });
  const worktrees = new GitWorktrees({ git, clone: host.arrow, remote: { repo }, token, mainBranch, mask });
  const tirionResults = join(folders.state, "tirion");
  const sandbox = join(SCRIPTS, "sandbox.sh");
  const scratch = join(folders.state, "scratch");
  const modelProbe = new TirionModelProbe({ host, resultFolder: tirionResults, mask });
  const adapters: CrewAdapters = {
    issues: sonar,
    gate: sonar,
    codeHost: github,
    builder: new TirionBuilder({ host, resultFolder: tirionResults, mask }),
    tests: new SandboxedChecks({ host, sandbox, verifyScripts: join(SCRIPTS, "verify"), scratch, apiPackage: API_PACKAGE, source: worktrees, mask }),
    behaviour: new SandboxedBehaviour({ host, sandbox, verifyScripts: join(SCRIPTS, "verify"), scratch, package: API_PACKAGE, source: worktrees, mask }),
    reviewer: new TirionReviewer({ host, resultFolder: tirionResults, worktrees, mask }),
    worktrees,
    clock,
    model: modelProbe,
    // The Planner's model only orders what the rules allow; when it fails, the round is ranked by the rules alone.
    planner: new TirionPlanner({ host, resultFolder: tirionResults, mask }),
  };
  const webhooks = slackWebhooks(process.env);
  const preflight = async ({ modelReachable, continuedNight }: PreflightStart): Promise<PreflightOutcome> => {
    const checks = preflightChecks({
      host,
      git,
      folders,
      limits: DEFAULT_LIMITS,
      sandbox,
      scratch,
      providerProfiles: [FIXER_MODEL.providerProfile, REVIEWER_MODEL.providerProfile],
      // A model the start probe found out begins an outage, so a lost sign-in only warns here.
      ...(modelReachable === false ? { unreachableProfile: modelProbe.providerProfile } : {}),
      // A restart of a night that is open waits out an outage instead of failing its preflight.
      continuedNight,
      clone: worktrees,
      codeHost: github,
      gate: sonar,
      slack: () => slackProblem(webhooks),
      voiceScripts: VOICE,
    });
    const outcome = await runPreflight(checks, mask);
    for (const warning of outcome.warnings) process.stderr.write(`Preflight warning: ${warning}\n`);
    if (outcome.problems.length > 0) print(["Night Crew does not start. The preflight failed:", ...outcome.problems.map((problem) => `  ${problem}`)]);
    return outcome;
  };
  const reason = await runCrew({
    folders,
    adapters,
    httpRetries,
    secrets,
    stop,
    preflight,
    dryRun,
    lock: stateFiles(STATE_FOLDER).lock,
    sonarProject: setting("NIGHTCREW_SONAR_PROJECT"),
    githubRepo: repo,
    voice: voiceDeps(scratch),
    // A dry run sends nothing to Slack, so the team never reads one as a night.
    ...(dryRun ? {} : { slack: { webhooks } }),
  });
  return STOP_EXIT_CODES[reason];
}

function doctor(): number {
  const { lines, healthy } = examine(STATE_FOLDER, stateFiles(STATE_FOLDER).lock, process.env);
  print(lines);
  return healthy ? 0 : PROBLEM_FOUND;
}

function checkLog(): number {
  const { files, lines, problems, notes } = verifyLog(RUNS_FOLDER);
  print([`${files} file(s), ${lines} line(s)`, ...(problems.length === 0 ? ["The hash chain is whole."] : problems), ...notes]);
  return problems.length === 0 ? 0 : PROBLEM_FOUND;
}

/** `watchdog` checks the heartbeat from a timer. `watchdog --down` runs once when the crew unit failed for good. */
async function watchdog(): Promise<number> {
  const files = stateFiles(STATE_FOLDER);
  const outcome = await runWatchdog(
    {
      files: { heartbeat: files.heartbeat, lock: files.lock, spell: safePath(STATE_FOLDER, "watchdog.json"), runsFolder: RUNS_FOLDER, database: files.database },
      clock: systemClock,
      bootId: readBootId(),
      table: linuxProcTable,
      self: ownProcess(),
      kill: (pid) => process.kill(pid, "SIGKILL"),
      mask: createMask(checkConfig(process.env).secrets),
      links: reportLinks(),
      heartbeatMs: DEFAULT_LIMITS.heartbeatMs,
      journal: (line) => process.stderr.write(`${line}\n`),
      slack: { webhooks: slackWebhooks(process.env) },
    },
    process.argv[3] === "--down" ? "down" : "timer",
  );
  print(outcome.lines);
  return outcome.exitCode;
}

/** Read-only checks of the real services. Only the owner runs it. */
async function probe(): Promise<number> {
  const { config, secrets, problems } = checkConfig(process.env);
  if (problems.length > 0) {
    print(["The probe does not run. Fix these environment variables first:", ...problems.map((problem) => `  ${problem}`)]);
    return STOP_EXIT_CODES.preflight_failed;
  }
  const setting = (name: string): string => config[name] ?? "";
  const { lines, exitCode } = await new Probe({
    settings: {
      sonar: { url: setting("NIGHTCREW_SONAR_URL"), project: setting("NIGHTCREW_SONAR_PROJECT"), token: setting("NIGHTCREW_SONAR_TOKEN") },
      github: { repo: setting("NIGHTCREW_GITHUB_REPO"), token: setting("NIGHTCREW_GITHUB_TOKEN"), mainBranch: setting("NIGHTCREW_MAIN_BRANCH"), git: setting("NIGHTCREW_GIT") },
      slack: { webhooks: slackWebhooks(process.env) },
    },
    clock: systemClock,
    signal: new AbortController().signal,
    mask: createMask(secrets),
  }).run();
  print(lines);
  return exitCode;
}

/** One sample of every message kind to the report route. It reads only the report webhook, never the critical one. */
async function slackPreviewCommand(): Promise<number> {
  const { variable } = ROUTES.report;
  const url = process.env[variable]?.trim() ?? "";
  const problem = url === "" ? "is not set" : webhookProblem(url);
  if (problem !== undefined) {
    print([`The preview does not run: ${variable} ${problem}.`]);
    return STOP_EXIT_CODES.preflight_failed;
  }
  const { lines, exitCode } = await slackPreview({ webhook: url, mask: createMask([url]), clock: systemClock, signal: new AbortController().signal });
  print(lines);
  return exitCode;
}

/** The fork and the SonarQube project from the settings, for links in a report. A setting that is not set gives no link. */
function reportLinks(): LinkSettings {
  const { config } = checkConfig(process.env);
  return linkSettingsOf({ githubRepo: config["NIGHTCREW_GITHUB_REPO"], sonarProject: config["NIGHTCREW_SONAR_PROJECT"] });
}

const RUN_ID = /^[A-Za-z0-9._-]{1,100}$/u;

/**
 * How the morning briefing is made: Kokoro from the voice venv and NIGHTCREW_VOICE_MODELS, in the sandbox, with a fresh
 * folder in `scratch`; else flite through NIGHTCREW_FFMPEG, or /usr/bin/ffmpeg, run with no shell. Host paths that do
 * not resolve leave only flite.
 */
function voiceDeps(scratch: string): VoiceDeps {
  const set = checkConfig(process.env).config["NIGHTCREW_FFMPEG"] ?? "";
  const flite = { run: runProgram, ffmpeg: set === "" ? DEFAULT_FFMPEG : set };
  try {
    return { ...flite, kokoro: kokoroSetupOf(hostPaths(process.env), { scripts: VOICE, sandbox: join(SCRIPTS, "sandbox.sh"), scratch }) };
  } catch (error) {
    if (!(error instanceof HostPathError)) throw error;
    return flite;
  }
}

/**
 * `report --run <id>` writes the Morning Report, the comic strip and the dashboard of one run again, from the run log
 * only, then the voice note, best effort.
 */
async function reportCommand(): Promise<number> {
  const options = process.argv.slice(3);
  const runId = options.length === 2 && options[0] === "--run" ? (options[1] ?? "") : "";
  if (!RUN_ID.test(runId) || runId === "." || runId === "..") {
    print(["Usage: night-crew report --run <run id>. Nothing written."]);
    return PROBLEM_FOUND;
  }
  if (readEvents(RUNS_FOLDER, runId).length === 0) {
    print([`The run log has no line of run ${runId}. Nothing written.`]);
    return PROBLEM_FOUND;
  }
  const mask = createMask(checkConfig(process.env).secrets);
  const links = reportLinks();
  const file = writeMorningReport({ runsFolder: RUNS_FOLDER, runId, mask, links });
  const { comic } = reportFiles(readEvents(RUNS_FOLDER, runId), runId);
  print([`Written: runs/${file}`, `Written: runs/${comic}`, `Written: runs/${dashboardOf(file)}`]);
  await makeVoiceNote({ runsFolder: RUNS_FOLDER, runId, mask, links }, voiceDeps(join(STATE_FOLDER, "scratch")), (outcome) =>
    print([
      outcome.result === "written" ? `Written: runs/${outcome.wav} and runs/${outcome.transcript} (${outcome.engine})` : `Morning briefing skipped: ${outcome.reason}.`,
    ]),
  );
  return 0;
}

/** `dashboard` writes `runs/index.html` from every run log under `runs/`, dry runs included. */
function dashboardCommand(): number {
  if (process.argv.length > 3) {
    print(["Usage: night-crew dashboard. Nothing written."]);
    return PROBLEM_FOUND;
  }
  const { file, runs } = writeCrewDashboard({ runsFolder: RUNS_FOLDER, mask: createMask(checkConfig(process.env).secrets), links: reportLinks() });
  print([`Written: runs/${file} (${runs} ${runs === 1 ? "run" : "runs"})`]);
  return 0;
}

/** Exits 0 only when a reboot should start the crew again. */
function nightOpen(): number {
  const { resume, why } = nightToResume(stateFiles(STATE_FOLDER).database);
  print([why]);
  return resume ? 0 : PROBLEM_FOUND;
}

const COMMANDS: Readonly<Record<string, () => number | Promise<number>>> = {
  run,
  doctor,
  "verify-log": checkLog,
  watchdog,
  "night-open": nightOpen,
  probe,
  "slack-preview": slackPreviewCommand,
  report: reportCommand,
  dashboard: dashboardCommand,
};

disableTelemetry();
const name = process.argv[2] ?? "";
const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
if (command === undefined) {
  print([`Usage: night-crew <${Object.keys(COMMANDS).join(" | ")}>`]);
  process.exitCode = STOP_EXIT_CODES.preflight_failed;
} else {
  process.exitCode = await command();
}
