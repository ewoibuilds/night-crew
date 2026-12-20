import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SandboxedBehaviour } from "../../src/adapters/sandboxed-behaviour.js";
import type { AttemptContext } from "../../src/adapters/types.js";
import { hostPaths } from "../../src/config/host.js";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { runOutsideCommand } from "../../src/omega/command-runner.js";
import { createMask } from "../../src/runlog/mask.js";
import { bwrapWorks } from "../support/bwrap.js";
import { tempFolder } from "../support/files.js";

const SANDBOX = fileURLToPath(new URL("../../../scripts/sandbox.sh", import.meta.url));
const VERIFY = fileURLToPath(new URL("../../../scripts/verify/", import.meta.url));
const BASE_SHA = "e".repeat(40);
const FILE = "minilib/__init__.py";
const BASE_CODE = "def value():\n    return 1\n\n\ndef other():\n    return 'x'\n";
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : Number(a > b));
const BASE_TESTS = "from minilib import other, value\n\n\ndef test_value():\n    assert value() == 1\n\n\ndef test_other():\n    assert other() == 'x'\n";

/** The real py310 venv, as on the run host. Without it, or without pytest and coverage in it, the test is skipped. */
function venvWorks(t: TestContext): boolean {
  const python = join(hostPaths(process.env).venvs.py310, "bin", "python");
  const ran = existsSync(python) ? spawnSync(python, ["-I", "-c", "import pytest, coverage"], { encoding: "utf8", timeout: 30_000 }) : undefined;
  if (ran?.status === 0) return true;
  const reason = ran === undefined ? `the py310 venv is absent: ${python}` : `the py310 venv has no pytest or coverage: ${ran.stderr.trim()}`;
  t.diagnostic(reason);
  t.skip(reason);
  return false;
}

/** A tiny library whose candidate changes line 2 of its one module, and a base test of it. */
function fixture(t: TestContext, candidateLine: string): { behaviour: SandboxedBehaviour; context: AttemptContext } {
  const root = tempFolder(t, "behaviour-proof");
  const base = join(root, "base-commit");
  mkdirSync(join(base, "minilib"), { recursive: true });
  mkdirSync(join(base, "tests"), { recursive: true });
  writeFileSync(join(base, FILE), BASE_CODE);
  writeFileSync(join(base, "tests", "test_minilib.py"), BASE_TESTS);
  const attemptId = createAttemptId();
  const worktree = join(root, "worktrees", attemptId);
  cpSync(base, worktree, { recursive: true });
  writeFileSync(join(worktree, FILE), BASE_CODE.replace("    return 1\n", `${candidateLine}\n`));
  const patch = `diff --git a/${FILE} b/${FILE}\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1,2 +1,2 @@\n def value():\n-    return 1\n+${candidateLine}`;
  const behaviour = new SandboxedBehaviour({
    host: hostPaths(process.env),
    sandbox: SANDBOX,
    verifyScripts: VERIFY,
    scratch: join(root, "state", "scratch"),
    package: "minilib",
    mask: createMask(),
    source: {
      diff: async () => ({ files: [FILE], patch }),
      exportTree: async (_sha, folder) => cpSync(base, folder, { recursive: true }),
    },
  });
  const context: AttemptContext = {
    jobKey: "AZ-1.key",
    attemptId,
    worktree,
    signal: new AbortController().signal,
    run: (command) => runOutsideCommand({ ...command, attemptId, worktree, role: "breaker" }),
  };
  return { behaviour, context };
}

test("both pytest runs in the real sandbox: a candidate that changes a return value breaks a base test", async (t) => {
  if (!venvWorks(t) || !bwrapWorks(t)) return;
  const { behaviour, context } = fixture(t, "    return 2");
  const before = readdirSync(context.worktree, { recursive: true, encoding: "utf8" }).sort(byCodeUnit);
  const outcome = await behaviour.compare(context, { baseSha: BASE_SHA, candidateSha: "f".repeat(40) });
  assert.equal(outcome.verdict, "broken", outcome.notes);
  assert.equal(outcome.failedTests?.length, 1);
  assert.match(outcome.failedTests?.[0] ?? "", /test_value$/u);
  assert.deepEqual(readdirSync(context.worktree, { recursive: true, encoding: "utf8" }).sort(byCodeUnit), before, "no cache, bytecode or coverage file in the worktree");
});

test("both pytest runs in the real sandbox: a candidate that keeps the value holds, and its changed line ran", async (t) => {
  if (!venvWorks(t) || !bwrapWorks(t)) return;
  const { behaviour, context } = fixture(t, "    return int('1')");
  const outcome = await behaviour.compare(context, { baseSha: BASE_SHA, candidateSha: "f".repeat(40) });
  assert.equal(outcome.verdict, "held", outcome.notes);
  assert.match(outcome.notes, /ran 1 of its 1 changed library line/u);
});
