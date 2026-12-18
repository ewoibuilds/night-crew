#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { resolve } from "node:path";
import { runWatchdog } from "./agents/watchdog.js";
import { checkConfig, slackWebhooks } from "./config/env.js";
import { DEFAULT_LIMITS } from "./config/limits.js";
import { disableTelemetry } from "./config/telemetry.js";
import { stateFiles } from "./crew.js";
import { examine } from "./doctor/doctor.js";
import { STOP_EXIT_CODES } from "./domain/stop-reasons.js";
import { ownProcess, readBootId } from "./process/identity.js";
import { Probe } from "./probe/probe.js";
import { nightToResume } from "./process/night-open.js";
import { linuxProcTable } from "./process/proc-table.js";
import { createMask } from "./runlog/mask.js";
import { verifyLog } from "./runlog/verify.js";
import { systemClock } from "./util/clock.js";
import { safePath } from "./util/safe-path.js";

const STATE_FOLDER = resolve("state");
const RUNS_FOLDER = resolve("runs");
const PROBLEM_FOUND = 1;

function print(lines: readonly string[]): void {
  process.stdout.write(`${lines.join("\n")}\n`);
}

function run(): number {
  const { problems } = checkConfig(process.env);
  if (problems.length > 0) {
    print(["Night Crew does not start. Fix these environment variables first:", ...problems.map((problem) => `  ${problem}`)]);
    return STOP_EXIT_CODES.preflight_failed;
  }
  print([
    "The configuration is valid, but Night Crew does not start.",
    "The adapters for SonarQube, GitHub and Tirion are not part of this version yet.",
  ]);
  return STOP_EXIT_CODES.preflight_failed;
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
