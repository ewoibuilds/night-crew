import { spawn } from "node:child_process";

/** An outside command that starts a child in its own session and then waits, like a tool with a daemon. */
const [, , attempt] = process.argv;
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
child.unref();
process.stdout.write(`${attempt ?? ""}\n`);
setInterval(() => undefined, 1_000);
