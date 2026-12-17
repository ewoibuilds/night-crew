# Night Crew

Night Crew is a team of [Omega](https://github.com/future-agi/omega) agents that works at night. It reads the open
SonarQube issues of a fork of an open-source Python library, picks the safe ones, and hands each one to Tirion running
headless to fix. Nothing merges until the tests, the SonarQube quality gate and the crew's own guards pass. A Morning
Report says what happened, including what went wrong.

**This version holds the durable core.** The state machine, checkpoints, lock, run log, agents and resume are complete
and tested against fake services. The adapters for the real SonarQube, GitHub, Tirion and Slack are not part of it yet,
so the `run` command checks its configuration and then says that it cannot start.

## What it does

1. The **Scout** reads the open issues, and the **Planner** ranks them by safety and picks the night's batch.
2. For each job, the **Fixer** gets its own worktree and a narrow brief.
3. The **Verifier** runs the guards and the tests, the **Breaker** compares behaviour, the Verifier reads the quality
   gate for that exact commit, and the **Reviewer** can veto.
4. A failed check sends its findings to the next attempt. After three attempts the job is parked.
5. Just before a merge, the pull request head, its gate and main are checked once more.
6. The **Reporter** writes the Morning Report on every stop. The **Sentinel** checks invariants while the crew works,
   and the **Watchdog** checks the heartbeat from a process of its own.

Every step is saved in one SQLite transaction before the next one starts. When the crew is killed, the next start stops
leftover processes, asks the outside services what really happened, and goes on from the last saved step.

## What it will never do

- Push to main, or force-push anywhere
- Edit the quality gate, CI, build settings or secrets
- Suppress an issue instead of fixing it
- Merge without a gate that is exactly `OK` for the exact commit
- Merge twice, or guess after a crash: a state it cannot explain is parked and reported as critical
- Stop a process it cannot prove to be its own

## Setup

You need **Linux** and **Node 22.18 or later**. The crew finds leftover processes through `/proc`, so it does not run on
macOS or Windows. Use a Linux machine, a virtual machine or WSL2 there.

```sh
npm ci --ignore-scripts
npm run build
node dist/src/main.js doctor
```

Secrets come only from environment variables. `.env.example` lists every name with a placeholder that does not work.

| Command | What it does |
|---|---|
| `node dist/src/main.js doctor` | Checks Node, the lock, free disk and memory, and names missing variables |
| `node dist/src/main.js verify-log` | Checks the hash chain of the run log in `runs/` |
| `node dist/src/main.js watchdog` | Says whether the heartbeat is alive |
| `node dist/src/main.js run` | Checks the configuration. It does not start the crew in this version |

Create the file `state/STOP` to stop a running crew after its current step. Ctrl+C and closing the terminal do the same,
with a limit of 60 seconds for the step.

| Exit code | Stop reasons |
|---|---|
| 0 | `completed`, `window_closed`, `budget_exhausted`, `operator_stop` |
| 2 | `preflight_failed`, or another crew is already running |
| 3 | `circuit_open`, `crash_loop` |
| 4 | `fatal` |

## Tests

```sh
npm test
```

This runs everything and writes lcov coverage to `coverage/lcov.info`. It takes a few minutes, because the crew is
really started and killed many times. To run one part after a build, name its files:

```sh
node scripts/run-tests.mjs "dist/test/unit/*.test.js"
```

The checks for the installed packages need the network:

```sh
node scripts/check-lock-age.mjs
npm audit signatures
npm audit --audit-level=high
```

## Pull the plug yourself

```sh
scripts/pull-the-plug.sh
```

It starts the crew against fake services, kills it with `kill -9` at a random step, starts it again, and prints where it
went on and how every job ended. You can choose the point and the signal:

```sh
scripts/pull-the-plug.sh state:VERIFYING
scripts/pull-the-plug.sh effect:merge SIGHUP
```

The full suite does this at every lifecycle state, after every saved intent and after every side effect, with `SIGKILL`
and with `SIGHUP`:

```sh
node scripts/run-tests.mjs "dist/test/plug/*.test.js"
```

## SonarQube on the target project

The target is the fork of the Python library that the crew works on. Set it up like this:

- **Quality profile:** Sonar's built-in Python profile "Sonar way comprehensive"
- **Quality gate:** unchanged. The crew reads the gate and never edits it
- **Token:** one that can only run analysis on that project

## Known limits

- Every command the crew starts carries an attempt id. A process that drops the id, detaches from its parent and leaves
  the worktree cannot be found.
- A process that uses a worktree without carrying the id, such as your editor, is left alone. The job is then parked as
  `orphan_alive`, so close editors and terminals in `worktrees/` while the crew works.
- Main can still move in the moment between the last check and the merge. When the real GitHub adapter is added, set the
  fork to require branches to be up to date before merging.

## AI tools used

- **Tirion** (builder): wrote the code, and is the Fixer that the crew calls
- **Claude Code** (review): reviews the changes

## Contributing

After cloning, turn on the hook that scans every commit for secrets with
[gitleaks](https://github.com/gitleaks/gitleaks):

```sh
git config core.hooksPath .githooks
```

Commits use `type(scope): short description`. Packages are pinned to exact versions that are at least 7 days old, except
`@future-agi/omega*`. Never install anything from the `@omega` scope on npm: it belongs to somebody else.

## Licence

Apache-2.0, see [LICENSE](LICENSE).
