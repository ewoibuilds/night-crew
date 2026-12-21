# How it works

## How one fix travels

1. The **Scout** reads the issue from SonarQube (`src/agents/scout.ts`, `src/adapters/sonarqube.ts`).
2. The **Planner** picks it: the rules decide what may be planned and a model ranks it (`src/agents/planner.ts`,
   `src/agents/planner-rank.ts`, `src/omega/tirion-model-provider.ts`).
3. The **Fixer**, Tirion headless, writes the fix in its own worktree (`src/agents/fixer.ts`,
   `src/adapters/tirion-builder.ts`, `src/adapters/git-worktrees.ts`).
4. The **Verifier** runs the guards and the tests (`src/agents/verifier.ts`, `src/adapters/sandboxed-checks.ts`).
5. The candidate is pushed, and the fork's workflow analyses that exact commit (`src/omega/side-effects.ts`).
6. The **Verifier** reads the quality gate for that commit (`src/agents/verifier.ts`, `src/omega/read-gate.ts`).
7. The **Reviewer**, Tirion read-only, can veto (`src/agents/reviewer.ts`, `src/adapters/tirion-reviewer.ts`).
8. The crew merges only the tested commit (`src/omega/side-effects.ts`, `src/domain/merge-check.ts`).
9. The **Reporter** writes the Morning Report (`src/agents/reporter.ts`, `src/report/morning-report.ts`).

## Omega in this crew

| Omega primitive | Used in |
|---|---|
| Workflow graph: `defineWorkflow`, `agentStep`, `inputStep`, `outputStep`, `workflowEdge`, loop edges with `workflowLoopEdge`, run by `AgentWorkflowRunner` | `src/omega/job-workflow.ts` |
| Workflow stream events for checkpoints (`AgentWorkflowStreamEvent`) | `src/omega/checkpoint-handler.ts` |
| Agent runner: `OmegaRuntime`, `agent`, `tool`, `ToolRegistry`, `ProviderRegistry` | `src/omega/runtime.ts` |
| Model provider interface (`ModelProvider`), filled by the crew's fixed rules | `src/omega/rule-provider.ts` |
| Model provider interface (`ModelProvider`), filled by a model through Tirion, for the Planner only | `src/omega/tirion-model-provider.ts` |
| Durable runs: `DurableRunController`, `DurableRunWorker`, `SqliteDurableRunStore` | `src/omega/night-run.ts` |
| Mailbox: `FileAgentMailboxStore` | `src/omega/mailbox.ts` |
| Worker recovery: `recoverOmegaWorkerSessionsFromArtifacts`, `FileOmegaWorkerRecoverySessionStore`, `createOmegaInteractiveWorkerSessionFromMailboxSnapshot` | `src/omega/recovery.ts` |
| Command subagent runner: `CommandSubagentRunner`, `createShellSubagentProfile`, `LocalSandbox` | `src/omega/command-runner.ts` |
| Memory: `FileMemoryStore` (`@future-agi/omega-memory`) | `src/omega/outcomes-memory.ts` |

The agents decide by fixed rules, so every decision is repeatable and can be checked against the log, and the only
step that writes code is the one the event asks Tirion to do.

The Planner now ranks with a model, through Tirion on the Claude plan, inside the rule floor. The rules first decide
which jobs may be planned this round (denied paths, the autonomy table, the rule table, the risk limit, obsolete
issues). The model only orders those jobs, at most 12, and gives each one a reason code from a fixed list:
`high_severity`, `proven_rule`, `quick_win`, `spread_files`, `after_failure_lower` or `other`. It cannot add or drop a
job, or change a kind, a mode or a limit: unknown keys are ignored, a job it leaves out goes after the ranked ones in
rule order, and an unknown reason becomes `other`. It sees crew facts only (keys, rules in plain words, file paths,
kinds, modes, risk, severity, past outcomes), never code or SonarQube message text. Its call runs read-only, without
tools, with at most 2 model requests and 2 minutes. The ranking is saved with the round before any job of it is
planned, so a resumed night reuses it and never asks again. When the call fails, the round keeps the rule order. Each
round writes one `planner.rank` line: `model` with the picked keys, their reason codes and the spend, or `rules_only`
with the reason. No model text goes into the log.
