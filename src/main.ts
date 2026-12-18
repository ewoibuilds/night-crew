#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { resolve } from "node:path";
import { watchHeartbeat } from "./agents/watchdog.js";
import { checkConfig } from "./config/env.js";
import { DEFAULT_LIMITS } from "./config/limits.js";
import { disableTelemetry } from "./config/telemetry.js";
import { stateFiles } from "./crew.js";
import { examine } from "./doctor/doctor.js";
import { STOP_EXIT_CODES } from "./domain/stop-reasons.js";
import { verifyLog } from "./runlog/verify.js";
import { systemClock } from "./util/clock.js";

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

async function watchdog(): Promise<number> {
  const health = await watchHeartbeat(stateFiles(STATE_FOLDER).heartbeat, DEFAULT_LIMITS.heartbeatMs, systemClock);
  print([`Heartbeat: ${health}`]);
  return health === "alive" ? 0 : PROBLEM_FOUND;
}

const COMMANDS: Readonly<Record<string, () => number | Promise<number>>> = { run, doctor, "verify-log": checkLog, watchdog };

disableTelemetry();
const name = process.argv[2] ?? "";
const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
if (command === undefined) {
  print([`Usage: night-crew <${Object.keys(COMMANDS).join(" | ")}>`]);
  process.exitCode = STOP_EXIT_CODES.preflight_failed;
} else {
  process.exitCode = await command();
}
