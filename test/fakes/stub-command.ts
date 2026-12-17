import { spawn } from "node:child_process";

const SLEEP = "setInterval(() => {}, 1000)";

/**
 * An outside command that never ends by itself. `child` also starts a child in its own process group and
 * session, and `stubborn` ignores SIGTERM. Only `quick` ends at once.
 */
const [, , mode] = process.argv;
if (mode === "quick") process.exit(0);
if (mode === "child") spawn(process.execPath, ["-e", SLEEP], { detached: true, stdio: "ignore" }).unref();
if (mode === "stubborn") process.on("SIGTERM", () => undefined);
setInterval(() => undefined, 1_000);
