import { disableTelemetry } from "../../src/config/telemetry.js";
import { runOutsideCommand } from "../../src/omega/command-runner.js";
import { hiddenCommand } from "../support/hidden-command.js";

const [, , folder, attemptId] = process.argv;
if (folder === undefined || attemptId === undefined) throw new Error("Usage: hidden-crew <folder> <attempt id>");
disableTelemetry();
await runOutsideCommand(hiddenCommand(folder, attemptId));
