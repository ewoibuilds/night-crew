import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(new URL("../coverage", import.meta.url), { recursive: true });

const patterns = process.argv.slice(2);
const result = spawnSync(
  process.execPath,
  [
    "--enable-source-maps",
    "--disable-warning=ExperimentalWarning",
    "--test",
    "--experimental-test-coverage",
    "--test-coverage-include=**/src/**",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=lcov",
    "--test-reporter-destination=coverage/lcov.info",
    ...(patterns.length > 0 ? patterns : ["dist/test/**/*.test.js"]),
  ],
  { cwd: root, stdio: "inherit" },
);
process.exitCode = result.status ?? 1;
