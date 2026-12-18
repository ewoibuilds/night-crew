# Night Crew

Night Crew is a team of [Omega](https://github.com/future-agi/omega) agents that works at night. It reads the open
SonarQube issues of a fork of an open-source Python library, picks the safe ones, and hands each one to Tirion running
headless to fix. Nothing merges until the tests, the SonarQube quality gate and the crew's own guards pass. A Morning
Report says what happened, including what went wrong.

**This version holds the durable core.** The state machine, checkpoints, lock, run log, agents and resume are complete
and tested against fake services. The adapters for the real SonarQube, GitHub, Tirion and Slack are not part of it yet,
so the `run` command checks its configuration and then says that it cannot start.

## What it does

1. The **Scout** reads the open issues, and the **Planner** ranks them by safety and picks this round's jobs.
2. For each job, the **Fixer** gets its own worktree and a narrow brief.
3. The **Verifier** runs the guards and the tests, the **Breaker** compares behaviour, the Verifier reads the quality
   gate for that exact commit, and the **Reviewer** can veto.
4. A failed check sends its findings to the next attempt. After three attempts the job is parked.
5. Just before a merge, the pull request head, its gate and main are checked once more.
6. The **Reporter** writes the Morning Report on every stop. The **Sentinel** checks invariants while the crew works,
   and the **Watchdog** checks the heartbeat from a process of its own.

Every step is saved in one SQLite transaction before the next one starts. When the crew is killed, the next start stops
leftover processes, asks the outside services what really happened, and goes on from the last saved step.

## A night in rounds

A night is a series of rounds of scout, plan and jobs. When the jobs of a round have ended, the next round starts. The
night ends when its window closes, when the operator stops it, when three jobs in a row get no answer from an outside
service, or on an error that cannot be explained. Running out of work or of a limit does not end it.

- **One job per file in each round.** After a merge the file has changed, so the other issues in that file are planned
  in a later round, against the new file.
- **A full round is not a skip.** A job without room stays open and is planned in a later round or on a later night.
  Only a denied path or a risk over the limit skips a job.
- **The right analysis.** After a merge, the Scout waits for SonarQube to analyse the head of main, up to the gate
  deadline. After the deadline it plans only files that are the same in the analysed commit and on main.
- **Pacing.** The night's limits are spread over its window. For each limit, the share allowed so far is
  `ceil(limit * elapsed / window)`, at least 1. A new job starts only when every count is below its share. Otherwise the
  crew writes `round.wait` and waits for the next share.
- **Nothing to do.** When a round finds no job, the crew writes `crew.idle` and scouts again after `idleRescanMs`.
- **No answer for the scout or plan.** When SonarQube or GitHub gives no usable answer to the scout or the plan, the
  crew writes `scout.wait` with the error and the next try, and tries the same round again after 1, 2, 4 and 8 minutes,
  then every 15 minutes (`scoutRetryMs`), while the window is open. This never ends the night.
- **Limits.** Once a limit is used up, no new job starts and the crew watches until the window closes. The stop note
  names every used-up limit and when it was reached. The counts come from the database, so a restart resets nothing.
  The window also counts from the start of the run in the database.

Every wait is cut short by a stop request or the end of the window. The heartbeat, the Sentinel and the kill switch keep
working while the crew waits. Every `aliveMs` the Sentinel writes `crew.alive` with the round, the active job and its
state, and the job counts, so a quiet stretch still has lines and a quiet hour still has its own file. All of these live
in `src/config/limits.ts`:

| Setting | Starting value |
|---|---|
| Jobs per night | 20 |
| Fixer runs per night | 40 |
| Pull requests per night | 10 |
| Merges per night | 5 |
| `idleRescanMs` | 30 minutes |
| `scoutRetryMs` | 1, 2, 4, 8, then 15 minutes |
| `aliveMs` | 5 minutes |
| `maxWastedShare` | 0.5 |

The Morning Report shows the number of rounds, the time spent working, waiting for pacing, waiting for SonarQube or
GitHub to answer the scout or plan, idle and down, and which
limits were used up. Its section "Tokens and value" gives the tokens of the Fixer and the Reviewer, the tokens per job
outcome and per merged fix, SonarQube issues removed per 100,000 tokens, and a verdict. The night is "Worth it" when at
least one fix merged and at most `maxWastedShare` of the tokens went to jobs that did not merge. A run that reports no
token count is named, and its tokens are never guessed.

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
| `node dist/src/main.js doctor` | Checks Node, the lock, free disk and available memory (`MemAvailable` in `/proc/meminfo`), and names missing variables |
| `node dist/src/main.js verify-log` | Checks the hash chain of the run log in `runs/` and each file against its pin in `runs/manifest.json`. The crew pins every file when it closes the log, the newest included. After a crash, or while a crew runs, it says that the newest file is not pinned. That is a note, not a broken chain |
| `node dist/src/main.js watchdog` | Says whether the heartbeat is alive |
| `node dist/src/main.js run` | Checks the configuration. It does not start the crew in this version |

Create the file `state/STOP` to stop a running crew after its current step. Ctrl+C and closing the terminal do the same,
with a limit of 60 seconds for the step.

| Exit code | Stop reasons |
|---|---|
| 0 | `window_closed`, `operator_stop` |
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
scripts/pull-the-plug.sh round:start:2
```

The full suite does this at 26 points, with `SIGKILL` and with `SIGHUP`: every lifecycle state, after every saved intent
and after every side effect, between rounds 1 and 2 (`round:end:1`, `round:start:2`), and during the scout and plan of
round 2 (`round:scouted:2`):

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
