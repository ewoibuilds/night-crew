import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { bwrapWorks } from "../support/bwrap.js";
import { tempFolder } from "../support/files.js";

const SANDBOX = fileURLToPath(new URL("../../../scripts/sandbox.sh", import.meta.url));

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Layout {
  readonly home: string;
  readonly work: string;
  readonly tmp: string;
  readonly outside: string;
}

/** As on the run host: the worktree and the temp folder lie inside the home folder. */
function layout(t: TestContext): Layout {
  const root = tempFolder(t, "sandbox");
  const home = join(root, "home");
  const work = join(home, "night-crew", "worktrees", "attempt-1");
  const tmp = join(home, "night-crew", "tmp", "attempt-1");
  const outside = join(root, "outside");
  for (const folder of [work, tmp, outside]) mkdirSync(folder, { recursive: true });
  return { home, work, tmp, outside };
}

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const sandboxed = ({ home, work, tmp }: Layout, options: readonly string[], command: readonly string[]): Promise<Ran> =>
  run(SANDBOX, ["--work", work, "--tmp", tmp, ...options, "--", ...command], {
    HOME: home,
    LANG: "C.UTF-8",
    PATH: "/usr/bin:/bin",
    NIGHTCREW_PROBE_NAME: "must not reach the sandbox",
  });

test("a listener on 127.0.0.1 cannot be reached from inside the sandbox", async (t) => {
  if (!bwrapWorks(t)) return;
  const place = layout(t);
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const connect = ["/bin/bash", "-c", 'exec 3<>"/dev/tcp/127.0.0.1/$PORT" && echo connected'];

  const outside = await run(connect[0] ?? "", connect.slice(1), { PATH: "/usr/bin:/bin", PORT: String(port) });
  assert.equal(outside.stdout.trim(), "connected", "the same line reaches the listener from outside");
  const before = connections;
  const inside = await sandboxed(place, ["--env", `PORT=${port}`], connect);
  assert.notEqual(inside.status, 0);
  assert.equal(inside.stdout, "");
  assert.equal(connections, before);
});

test("only the worktree and the temp folder can be written, and a write to the blank home stays inside", async (t) => {
  if (!bwrapWorks(t)) return;
  const place = layout(t);
  const venvs = join(place.home, "venvs");
  mkdirSync(venvs);
  const script = [
    "pwd",
    'for target in /etc/x /usr/x "$OUT/x" "$RO/x" "$HOME/x" "$PWD/x" /tmp/x; do',
    '  if : > "$target" 2>/dev/null; then echo "wrote $target"; else echo "refused $target"; fi',
    "done",
  ].join("\n");
  const ran = await sandboxed(place, ["--ro", venvs, "--env", `OUT=${place.outside}`, "--env", `RO=${venvs}`], ["/bin/bash", "-c", script]);
  assert.equal(ran.status, 0, ran.stderr);
  const [cwd, ...lines] = ran.stdout.trim().split("\n");
  assert.equal(cwd, place.work);
  assert.deepEqual(lines, [
    "refused /etc/x",
    "refused /usr/x",
    `refused ${place.outside}/x`,
    `refused ${venvs}/x`,
    `wrote ${place.home}/x`,
    `wrote ${place.work}/x`,
    "wrote /tmp/x",
  ]);
  assert.equal(existsSync(join(place.work, "x")), true);
  assert.equal(existsSync(join(place.tmp, "x")), true);
  for (const host of [join(place.outside, "x"), join(venvs, "x"), join(place.home, "x")]) {
    assert.equal(existsSync(host), false, `${host} must not exist on the host`);
  }
});

test("the command sees only HOME, PATH, LANG, TMPDIR, the --env values and the PWD bubblewrap sets to the worktree", async (t) => {
  if (!bwrapWorks(t)) return;
  const place = layout(t);
  const ran = await sandboxed(place, ["--env", "PYTHONDONTWRITEBYTECODE=1"], ["/usr/bin/env"]);
  assert.equal(ran.status, 0, ran.stderr);
  const env = Object.fromEntries(ran.stdout.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  // `/usr/bin/env` runs without a shell, so no name comes from one. bubblewrap itself sets PWD, even with --clearenv.
  assert.deepEqual(env, { HOME: place.home, LANG: "C.UTF-8", PATH: "/usr/bin:/bin", PWD: place.work, PYTHONDONTWRITEBYTECODE: "1", TMPDIR: "/tmp" });
});

test("a venv whose python links into uv's folder starts only when both are bound", async (t) => {
  if (!bwrapWorks(t)) return;
  const place = layout(t);
  const uvPython = join(place.home, ".local", "share", "uv", "python");
  const interpreter = join(uvPython, "cpython-3.10-linux", "bin", "python3.10");
  mkdirSync(join(interpreter, ".."), { recursive: true });
  writeFileSync(interpreter, '#!/bin/sh\necho "python ok"\n');
  chmodSync(interpreter, 0o755);
  const venv = join(place.home, "venvs", "py310");
  mkdirSync(join(venv, "bin"), { recursive: true });
  symlinkSync(interpreter, join(venv, "bin", "python"));
  const python = [join(venv, "bin", "python")];

  const both = await sandboxed(place, ["--ro", venv, "--ro", uvPython], python);
  assert.deepEqual([both.status, both.stdout.trim()], [0, "python ok"], both.stderr);
  const venvOnly = await sandboxed(place, ["--ro", venv], python);
  assert.notEqual(venvOnly.status, 0);
  assert.equal(venvOnly.stdout, "", "the blank home hides uv's folder");
});

test("a wrong call exits 125 with a message before bubblewrap starts", async (t) => {
  const place = layout(t);
  const { work, tmp } = place;
  const missing = join(place.outside, "missing");
  const env = { HOME: place.home, PATH: "/usr/bin:/bin" };
  const config = join(place.home, ".config");
  const settings = join(config, "night-crew");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, "env"), "NIGHTCREW_PROBE_NAME=not a secret\n");
  const homeLink = join(place.outside, "home-link");
  symlinkSync(place.home, homeLink);
  const cases: [string, string[], NodeJS.ProcessEnv][] = [
    ["a relative worktree", ["--work", "worktree", "--tmp", tmp, "--", "/bin/true"], env],
    ["a missing temp folder", ["--work", work, "--tmp", missing, "--", "/bin/true"], env],
    ["a missing read-only path", ["--work", work, "--tmp", tmp, "--ro", missing, "--", "/bin/true"], env],
    ["a relative read-only path", ["--work", work, "--tmp", tmp, "--ro", "venvs", "--", "/bin/true"], env],
    ["the root folder", ["--work", work, "--tmp", tmp, "--ro", "/", "--", "/bin/true"], env],
    ["a file as the worktree", ["--work", SANDBOX, "--tmp", tmp, "--", "/bin/true"], env],
    ["no worktree", ["--tmp", tmp, "--", "/bin/true"], env],
    ["no command", ["--work", work, "--tmp", tmp, "--"], env],
    ["no value", ["--work", work, "--tmp"], env],
    ["an unknown option", ["--work", work, "--tmp", tmp, "--net", "--", "/bin/true"], env],
    ["an --env without a name", ["--work", work, "--tmp", tmp, "--env", "=1", "--", "/bin/true"], env],
    ["an --env that sets PATH", ["--work", work, "--tmp", tmp, "--env", "PATH=/tmp", "--", "/bin/true"], env],
    ["a relative HOME", ["--work", work, "--tmp", tmp, "--", "/bin/true"], { ...env, HOME: "home" }],
    ["no HOME", ["--work", work, "--tmp", tmp, "--", "/bin/true"], { PATH: env.PATH }],
    ["the home folder as the worktree", ["--work", place.home, "--tmp", tmp, "--", "/bin/true"], env],
    ["the home folder as the temp folder", ["--work", work, "--tmp", place.home, "--", "/bin/true"], env],
    ["the home folder read-only", ["--work", work, "--tmp", tmp, "--ro", place.home, "--", "/bin/true"], env],
    ["a folder that holds the home folder", ["--work", work, "--tmp", tmp, "--ro", join(place.home, ".."), "--", "/bin/true"], env],
    ["a link to the home folder", ["--work", work, "--tmp", tmp, "--ro", homeLink, "--", "/bin/true"], env],
    ["a folder that holds the settings", ["--work", work, "--tmp", tmp, "--ro", config, "--", "/bin/true"], env],
    ["the settings folder", ["--work", work, "--tmp", tmp, "--ro", settings, "--", "/bin/true"], env],
    ["a file in the settings folder", ["--work", work, "--tmp", tmp, "--ro", join(settings, "env"), "--", "/bin/true"], env],
  ];
  for (const [name, args, callEnv] of cases) {
    const ran = await run(SANDBOX, args, callEnv);
    assert.equal(ran.status, 125, name);
    assert.match(ran.stderr, /^sandbox\.sh: /, name);
  }
});
