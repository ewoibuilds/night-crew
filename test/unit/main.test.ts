import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { checkConfig, DEFAULT_GIT, OPTIONAL_VARIABLES, REQUIRED_VARIABLES } from "../../src/config/env.js";
import { HOST_SETTINGS } from "../../src/config/host.js";
import { diagnose } from "../../src/doctor/doctor.js";
import { judgeMachine, nodeIsSupported, type MachineFacts } from "../../src/doctor/machine.js";
import { tempFolder } from "../support/files.js";

const MAIN = fileURLToPath(new URL("../../src/main.js", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../../../.env.example", import.meta.url));

/** Built from parts, so that no Slack webhook appears in the source. */
const webhook = (name: string): string => ["https://hooks.", "slack.com/services/", "test-only/", name.toLowerCase()].join("");

/** Plain settings whose value in .env.example is a real one. */
const REAL_IN_EXAMPLE = new Set(["NIGHTCREW_SONAR_URL", "NIGHTCREW_MAIN_BRANCH"]);

const VALID: Readonly<Record<string, string>> = Object.fromEntries(
  REQUIRED_VARIABLES.map((name) => {
    if (name.startsWith("SLACK")) return [name, webhook(name)];
    if (name === "NIGHTCREW_SONAR_URL") return [name, "https://sonarcloud.io"];
    if (name === "NIGHTCREW_MAIN_BRANCH") return [name, "master"];
    if (name === "NIGHTCREW_GITHUB_REPO") return [name, "owner/library"];
    return [name, `value-of-${name.toLowerCase()}`];
  }),
);

function main(t: TestContext, args: readonly string[], env: Readonly<Record<string, string>> = {}) {
  const { status, stdout } = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, ...args], {
    cwd: tempFolder(t, "main"),
    env: { PATH: process.env["PATH"] ?? "", ...env },
    encoding: "utf8",
  });
  return { status, stdout };
}

test("the required variables are the ones in .env.example, whose values are all refused", () => {
  const pairs = readFileSync(EXAMPLE, "utf8").split("\n").filter((line) => /^[A-Z]/.test(line)).map((line) => line.split(/=(.*)/s, 2));
  const example = Object.fromEntries(pairs.map(([name = "", value = ""]) => [name, value]));
  for (const name of REQUIRED_VARIABLES) assert.ok(name in example, name);
  const refused = checkConfig(example).problems.map((problem) => problem.split(" ")[0]);
  assert.deepEqual(refused, REQUIRED_VARIABLES.filter((name) => !REAL_IN_EXAMPLE.has(name)));
  for (const name of OPTIONAL_VARIABLES) assert.ok(!(name in example), `${name} is left out of .env.example`);
  assert.equal(example["NIGHTCREW_GIT"], DEFAULT_GIT);
  assert.deepEqual(REQUIRED_VARIABLES.filter((name) => name.startsWith("SLACK")), ["SLACK_WEBHOOK_CRITICAL", "SLACK_WEBHOOK_REPORT"]);
});

test("missing, short, malformed and shared values are refused by name, without the value", () => {
  assert.deepEqual(checkConfig(VALID).problems, []);
  const { problems } = checkConfig({
    ...VALID,
    NIGHTCREW_SONAR_TOKEN: "tiny-value",
    NIGHTCREW_GITHUB_REPO: "no-slash",
    NIGHTCREW_SONAR_ORG: "",
    SLACK_WEBHOOK_REPORT: VALID["SLACK_WEBHOOK_CRITICAL"],
    SLACK_WEBHOOK_COST: "https://example.invalid/hooks/not-a-slack-webhook-at-all",
    SLACK_WEBHOOK_SECURITY: VALID["SLACK_WEBHOOK_CRITICAL"],
  });
  const text = problems.join("\n");
  assert.match(text, /NIGHTCREW_SONAR_TOKEN is too short/);
  assert.match(text, /NIGHTCREW_GITHUB_REPO does not have the expected form/);
  assert.match(text, /NIGHTCREW_SONAR_ORG is missing/);
  assert.match(text, /SLACK_WEBHOOK_REPORT has the same value as SLACK_WEBHOOK_CRITICAL/);
  assert.match(text, /SLACK_WEBHOOK_COST does not have the expected form/);
  assert.match(text, /SLACK_WEBHOOK_SECURITY has the same value as SLACK_WEBHOOK_CRITICAL/);
  assert.ok(!/SLACK_WEBHOOK_(ERRORS|ACTIVITY)/u.test(text), "an inactive route that is not set is no problem");
  assert.ok(!text.includes("tiny-value"));
  assert.ok(!text.includes("hooks.slack.com"));
});

test("NIGHTCREW_GIT is /usr/bin/git when left out, and only an absolute path to an executable file is taken", (t) => {
  assert.equal(checkConfig(VALID).config["NIGHTCREW_GIT"], DEFAULT_GIT);
  assert.equal(checkConfig({ ...VALID, NIGHTCREW_GIT: "  " }).config["NIGHTCREW_GIT"], DEFAULT_GIT);
  assert.deepEqual(checkConfig({ ...VALID, NIGHTCREW_GIT: DEFAULT_GIT }).problems, []);
  const folder = tempFolder(t, "git-setting");
  const plain = join(folder, "plain-file");
  writeFileSync(plain, "#!/bin/sh\n");
  chmodSync(plain, 0o644);
  const directory = join(folder, "a-directory");
  mkdirSync(directory);
  for (const [value, reason] of [
    ["git", "must be an absolute path"],
    ["usr/bin/git", "must be an absolute path"],
    [join(folder, "no-such-git"), "names no file"],
    [plain, "is not executable"],
    [directory, "is not a file"],
  ] as const) {
    const { problems } = checkConfig({ ...VALID, NIGHTCREW_GIT: value });
    assert.deepEqual(problems, [`NIGHTCREW_GIT ${reason}`], value);
    assert.ok(!problems.join("\n").includes(folder), "the value is never shown");
  }
});

test("a host path setting may be left out, and one that is set must be absolute", () => {
  for (const name of Object.values(HOST_SETTINGS)) {
    assert.ok(OPTIONAL_VARIABLES.includes(name), name);
    assert.deepEqual(checkConfig({ ...VALID, [name]: "/srv/night-crew/x" }).problems, [], name);
    assert.deepEqual(checkConfig({ ...VALID, [name]: "relative/x" }).problems, [`${name} must be an absolute path`]);
  }
});

for (const command of ["run", "probe"]) {
  test(`${command} refuses to start when NIGHTCREW_GIT is not an absolute path`, (t) => {
    const { status, stdout } = main(t, [command], { ...VALID, NIGHTCREW_GIT: "git" });
    assert.equal(status, 2);
    assert.match(stdout, /Fix these environment variables first:\n {2}NIGHTCREW_GIT must be an absolute path\n$/u);
  });
}

test("run refuses to start without its configuration", (t) => {
  const { status, stdout } = main(t, ["run"]);
  assert.equal(status, 2);
  for (const name of REQUIRED_VARIABLES) assert.ok(stdout.includes(name), name);
});

test("run with a valid configuration but no usable HOME or host path does not start", (t) => {
  assert.deepEqual(main(t, ["run"], VALID), { status: 2, stdout: "Night Crew does not start.\n  HOME must be set to an absolute path.\n" });
  const relative = main(t, ["run", "--dry-run"], { ...VALID, HOME: "/home/crew", NIGHTCREW_ARROW_DIR: "arrow" });
  assert.equal(relative.status, 2);
  assert.match(relative.stdout, /NIGHTCREW_ARROW_DIR must be an absolute path/);
});

test("run refuses any option but --dry-run, so a mistyped dry run never starts a real night", (t) => {
  for (const options of [["--dryrun"], ["--dry-run", "--dry-run"], ["now"]]) {
    assert.deepEqual(main(t, ["run", ...options], VALID), { status: 2, stdout: "Usage: night-crew run [--dry-run]. Nothing started.\n" }, options.join(" "));
  }
});

test("doctor names missing variables and never prints a value", (t) => {
  const { status, stdout } = main(t, ["doctor"], { NIGHTCREW_SONAR_TOKEN: "a-value-that-must-not-show" });
  assert.equal(status, 1);
  assert.match(stdout, /Lock: free/);
  assert.match(stdout, /missing environment variables: .*NIGHTCREW_GITHUB_TOKEN/);
  assert.ok(!stdout.includes("NIGHTCREW_SONAR_TOKEN"));
  assert.ok(!stdout.includes("must-not-show"));
});

test("verify-log, watchdog and an unknown command answer with an exit code", (t) => {
  assert.deepEqual(main(t, ["verify-log"]), { status: 0, stdout: "0 file(s), 0 line(s)\nThe hash chain is whole.\n" });
  const watched = main(t, ["watchdog"]);
  assert.equal(watched.status, 0, "a missing heartbeat starts a spell, and nothing is killed");
  assert.match(watched.stdout, /^Heartbeat: missing\. No running crew could be proven/);
  assert.deepEqual(main(t, ["night-open"]), { status: 1, stdout: "No night has started yet.\n" });
  assert.equal(main(t, ["constructor"]).status, 2);
});

test("doctor reports an unfit machine", () => {
  const machine: MachineFacts = { platform: "linux", nodeVersion: "22.18.0", freeDisk: 10_000, availableMemory: 4_000 };
  assert.deepEqual(judgeMachine(machine), []);
  assert.match(judgeMachine({ ...machine, platform: "darwin" }).join(), /needs Linux/);
  assert.match(judgeMachine({ ...machine, freeDisk: 1, availableMemory: 1 }).join(), /disk.*memory/);
  assert.equal(diagnose({ machine, lock: "free", missing: [] }).healthy, true);
  assert.deepEqual(["22.17.9", "22.18.0", "23.0.0", "20.19.0"].map(nodeIsSupported), [false, true, true, false]);
});
