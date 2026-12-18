import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { AttemptContext } from "../../src/adapters/types.js";
import { hostPaths, type HostPaths } from "../../src/config/host.js";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { runOutsideCommand, type CommandRole } from "../../src/omega/command-runner.js";
import { tempFolder } from "./files.js";

/**
 * A fake run host: a home folder with a stub `tirion` in its program folder, which is first on the child's PATH. The
 * stub writes down its environment, arguments, folder and stdin, then copies the prepared result file and exits with
 * the prepared code. It never starts a model.
 */
export interface StubTirion {
  readonly host: HostPaths;
  readonly root: string;
  readonly resultFolder: string;
  /** Prepares the next run. `result` undefined leaves no result file. */
  next(exitCode: number, result?: string | object): void;
  /** Also run by the stub: a shell line that runs in the worktree, such as one that writes a file. */
  alsoRun(line: string): void;
  /** What the stub prints on stdout for the next run, such as a JSONL event stream. `next` clears it. */
  stream(text: string): void;
  ran(): boolean;
  env(): Record<string, string>;
  args(): string[];
  cwd(): string;
  stdin(): string;
  /** A fresh attempt worktree outside the home folder, and a context that starts commands for real. */
  context(role?: CommandRole): AttemptContext;
}

const script = (out: string): string => `#!/bin/sh
out='${out}'
env > "$out/env"
printf '%s\\n' "$@" > "$out/args"
pwd > "$out/cwd"
cat > "$out/stdin"
result=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--result-file" ]; then result="$2"; fi
  shift
done
if [ -f "$out/also" ]; then . "$out/also"; fi
if [ -f "$out/stream" ]; then cat "$out/stream"; fi
if [ -f "$out/result" ]; then cp "$out/result" "$result"; fi
exit "$(cat "$out/exit")"
`;

export function stubTirion(t: TestContext): StubTirion {
  const root = tempFolder(t, "tirion");
  const home = join(root, "home");
  const out = join(root, "stub-out");
  const host = hostPaths({ HOME: home });
  mkdirSync(host.binDir, { recursive: true });
  mkdirSync(out);
  writeFileSync(host.tirion, script(out));
  chmodSync(host.tirion, 0o755);
  const read = (name: string): string => readFileSync(join(out, name), "utf8");
  return {
    host,
    root,
    resultFolder: join(root, "state", "tirion"),
    next(exitCode, result) {
      writeFileSync(join(out, "exit"), String(exitCode));
      rmSync(join(out, "result"), { force: true });
      for (const name of ["env", "args", "cwd", "stdin", "stream"]) rmSync(join(out, name), { force: true });
      if (result !== undefined) writeFileSync(join(out, "result"), typeof result === "string" ? result : JSON.stringify(result));
    },
    alsoRun(line) {
      writeFileSync(join(out, "also"), `${line}\n`);
    },
    stream(text) {
      writeFileSync(join(out, "stream"), text);
    },
    ran: () => existsSync(join(out, "args")),
    env: () => Object.fromEntries(read("env").split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])),
    args: () => read("args").trimEnd().split("\n"),
    cwd: () => read("cwd").trim(),
    stdin: () => read("stdin"),
    context(role = "fixer") {
      const attemptId = createAttemptId();
      const worktree = join(root, "worktrees", attemptId);
      mkdirSync(worktree, { recursive: true });
      return {
        jobKey: "AZ-1.key",
        attemptId,
        worktree,
        signal: new AbortController().signal,
        run: (command) => runOutsideCommand({ ...command, attemptId, worktree, role }),
      };
    },
  };
}

/** A result file in Tirion 0.5.0's shape, with made-up numbers. */
export const SESSION_RESULT = {
  exit_code: 0,
  exit_classification: "success",
  session_id: "s",
  final_text: "ok",
  usage: {
    pricing_status: [{ provider: "anthropic", status: "known" }],
    session: {
      input_tokens: 9_000,
      output_tokens: 700,
      reasoning_output_tokens: 300,
      cached_input_tokens: 2_000,
      cache_write_input_tokens: 6_000,
      estimated_usd_micros: 42_000,
      subscription_covered_usd_micros: 42_000,
    },
    provider_requests: [{ input_tokens: 9_000, output_tokens: 700 }],
  },
};

/** One line of Tirion's JSONL event stream. */
export const wireEvent = (type: string, data: object): string => `${JSON.stringify({ type, data })}\n`;

/** A tool call Tirion started, then denied, in the order Tirion 0.5.0 writes them under fail-on-ask. */
export const deniedCall = (callId: string, name: string, args: object): string =>
  wireEvent("tool_call_started", { call_id: callId, name, arguments: args }) +
  wireEvent("approval_denied", { tool_name: name, reason: "The command requested this write access before starting." }) +
  wireEvent("failed", { message: "non-interactive prompt requested permission", session_cost: null, outcome: { status: "failed" } }) +
  wireEvent("permission_effect_settled", { toolCallId: `${callId}:pathgrant`, effectId: "permission.path-grant.deny.once", key: { action: "deny", scope: "once" }, outcome: "applied" });

/** A result file as Tirion writes it. */
export const tirionResult = (exitCode: number, classification: string, more: object = {}): object => ({
  exit_code: exitCode,
  exit_classification: classification,
  session_id: "session-1",
  usage: { input_tokens: 10, output_tokens: 5 },
  final_text: "done",
  ...more,
});
