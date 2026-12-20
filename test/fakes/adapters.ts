import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AttemptContext, CrewAdapters } from "../../src/adapters/types.js";
import type { CommandRole } from "../../src/omega/command-runner.js";
import type { Clock } from "../../src/util/clock.js";
import { hiddenCommand } from "../support/hidden-command.js";
import { SkipClock } from "../support/skip-clock.js";
import { FakeCodeHost } from "./code-host.js";
import { fakePlanner, type FakePlannerMode } from "./planner.js";
import { answer, gateKey, type FakeWorld, type Script } from "./world.js";
import { FakeWorktrees } from "./worktrees.js";

const STUB = fileURLToPath(new URL("./stub-command.js", import.meta.url));

export interface FakeOptions {
  /** This role starts a real process, so that a killed crew leaves one behind. */
  readonly realCommand?: { readonly role: CommandRole; readonly mode: string };
  /** Sleeps skip ahead unless a test needs time to pass for real. */
  readonly clock?: Clock;
  /** The Planner ranks with a fake model that answers this way. Without it, every round is ranked by rules only. */
  readonly planner?: FakePlannerMode;
}

export const REVIEWER_MODEL = "fake-reviewer";

/** What a run reports when its script names no count. */
export const FIXER_TOKENS = 1_000;
export const REVIEWER_TOKENS = 400;

/** Every call leaves a line in the world's call log, named after the attempt, so repeats can be counted. */
export function fakeAdapters(world: FakeWorld, options: FakeOptions = {}): CrewAdapters {
  const issueOf = (jobKey: string): string => jobKey.slice(0, jobKey.indexOf("."));
  const enter = async (role: CommandRole, context: AttemptContext): Promise<{ script: Script; number: number; call: number }> => {
    const issue = issueOf(context.jobKey);
    world.count(role, `${issue} ${context.attemptId}`);
    const attempts = new Set(world.calls("fixer").map(({ subject }) => subject).filter((subject) => subject.startsWith(`${issue} `)));
    // Which run of this role for the issue this is, counting a retry within one attempt as a run of its own.
    const call = world.calls(role).filter(({ subject }) => subject.startsWith(`${issue} `)).length;
    const { realCommand } = options;
    if (realCommand?.role === role) {
      const { command, args } =
        realCommand.mode === "hidden"
          ? hiddenCommand(dirname(context.worktree), context.attemptId)
          : { command: process.execPath, args: [STUB, realCommand.mode, context.attemptId] };
      await context.run({ command, args, timeoutMs: 120_000 });
    }
    return { script: world.script(issue), number: attempts.size, call };
  };

  const clock = options.clock ?? new SkipClock(join(world.folder, "skipped-ms"));
  return {
    ...(options.planner === undefined ? {} : { planner: fakePlanner(world, options.planner) }),
    clock,
    codeHost: new FakeCodeHost(world, clock),
    worktrees: new FakeWorktrees(world),
    issues: {
      openIssues: async () => {
        world.count("scout", "all");
        return { ...world.analysedIssues(), skipped: 0 };
      },
      isOpen: async (issueKey) => world.state.issues.some((issue) => issue.issueKey === issueKey) && world.script(issueKey).open,
    },
    gate: {
      // The analysis itself runs when the fake code host takes a push, as the fork's CI does.
      read: async (target) => world.state.gates[gateKey(target)],
      // Main's newest analysis is of its head. A head nobody analysed reads as OK, as main was before the night.
      mainGate: async () => {
        const { mainSha, gates } = world.state;
        return gates[gateKey({ sha: mainSha })] ?? { sha: mainSha, status: "OK", complete: true, problems: [] };
      },
      countOpenIssues: async () => world.state.issues.length,
      // A crew branch is a short branch: only the issues new on it are listed.
      newIssues: async (branch, file) => {
        world.count("new_issues", `${branch} ${file}`);
        return (world.state.branchIssues?.[branch] ?? []).filter((issue) => issue.file === file).map(({ rule, line, message }) => ({ rule, line, message }));
      },
    },
    builder: {
      fix: async (context, brief) => {
        const { script, number, call } = await enter("fixer", context);
        appendFileSync(join(world.folder, "briefs.jsonl"), `${JSON.stringify({ attemptId: context.attemptId, brief })}\n`);
        const exitCode = answer(script.exitCodes, number);
        const issue = world.state.issues.find(({ issueKey }) => issueKey === issueOf(context.jobKey));
        if (exitCode === 0 && issue !== undefined) {
          appendFileSync(join(context.worktree, issue.file), `# fixed in attempt ${number}\n`);
        }
        const classification = exitCode === 0 ? "success" : "failure";
        const tokens = answer(script.fixerTokens ?? [FIXER_TOKENS], call);
        const usdMicros = answer(script.fixerUsd ?? [null], call);
        return { exitCode, classification, sessionId: `session-${number}`, tokens, usdMicros, finalText: "" };
      },
    },
    tests: {
      run: async (context) => {
        const { script, number } = await enter("verifier", context);
        const green = answer(script.testsPass, number);
        const checks = script.checks ?? ["pytest-3.14"];
        const check = checks.at(-1) ?? "";
        return { passed: green, check, output: green ? "" : "tests: 1 failed", checks, checkMs: checks.map((_, index) => 10 * (index + 1)) };
      },
    },
    behaviour: {
      compare: async (context) => {
        const { script, number } = await enter("breaker", context);
        return { verdict: answer(script.sameBehaviour, number) ? "held" : "broken", notes: "breaker: the output differs" };
      },
    },
    reviewer: {
      model: REVIEWER_MODEL,
      promptVersion: "1",
      review: async (context) => {
        const { script, number, call } = await enter("reviewer", context);
        const tokens = answer(script.reviewerTokens ?? [REVIEWER_TOKENS], call);
        const outcome = answer(script.approved, number) ? "approved" : "refused";
        return { outcome, reasons: ["reviewer: the change is too wide"], cause: `the fake Reviewer ${outcome} the candidate`, tokens };
      },
    },
  };
}
