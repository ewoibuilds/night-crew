# Night Crew

Night Crew is a team of [Omega](https://github.com/future-agi/omega) agents that works at night. It reads the open
SonarQube issues of a fork of an open-source Python library, picks the safe ones, and hands each one to Tirion running
headless to fix. Nothing merges until the tests, the SonarQube quality gate and the crew's own guards pass. A Morning
Report says what happened, including what went wrong.

**This version runs real nights.** The state machine, checkpoints, lock, run log, agents and resume are complete. The
adapters for SonarQube Cloud, GitHub, Slack, Tirion, the checks in a bubblewrap sandbox and git worktrees are built
and tested against local fakes, and `night-crew probe` checks the services against the live ones. `run` checks the
host in a preflight and starts the night; `run --dry-run` does the same and stops before the first push. The Breaker
runs the base's own tests against the changed library, and a test that passed before and fails now fails the attempt.

## Evidence

- Night page and crew dashboard: https://ewoibuilds.github.io/night-crew/runs/ (published after the first submitted
  night).
- Run logs and Morning Reports: the `runs/` folder in this repository, from the first submitted night. Check that the
  log chain is whole and unchanged with `node dist/src/main.js verify-log`: it checks the hash chain of the run log and
  each file against its pin in `runs/manifest.json`.
- [Fork PR 15](https://github.com/ewoibuilds/arrow/pull/15) merged only on its second attempt, after the SonarQube
  quality gate failed the first: [The gate stopped the crew](#the-gate-stopped-the-crew).
- The service was killed with SIGKILL in the middle of a fix and picked up from its last step:
  [Pull the plug](#pull-the-plug).

## See it working

Omega agents hand every code change to Tirion, and nothing merges until SonarQube passes it. The agents find the
SonarQube issues, plan the jobs, run the checks and decide; Tirion writes each fix and reviews it; the SonarQube
quality gate on the exact commit decides whether it may merge.

```mermaid
flowchart TD
  sonar[("SonarQube Cloud<br/>open issues")]
  scout["Scout<br/>(Omega agent)"]
  planner["Planner<br/>(Omega agent, model-ranked)"]
  fixer["Fixer<br/>(Tirion, headless, own worktree)"]
  verify["Verifier: guards and tests in a sandbox<br/>(Omega agent)"]
  breaker["Breaker: the base's tests against the change<br/>(Omega agent, sandbox)"]
  push["Push the candidate<br/>(Omega agent: Supervisor)"]
  analyse["Fork workflow analyses the exact commit<br/>(SonarQube Cloud)"]
  gate["Verifier reads the gate<br/>(Omega agent)"]
  reviewer["Reviewer<br/>(Tirion, read-only, veto)"]
  merge["Supervisor merges only that commit<br/>(Omega agent)"]
  reporter["Reporter: Morning Report<br/>(Omega agent)"]
  sentinel["Sentinel<br/>(Omega agent)"]
  watchdog["Watchdog<br/>(separate process)"]

  sonar --> scout --> planner --> fixer --> verify --> breaker --> push --> analyse --> gate --> reviewer --> merge --> reporter
  verify -. "a check fails: candidate 2 with the findings" .-> fixer
  breaker -. "a base test that passed now fails" .-> fixer
  gate -. "the gate fails" .-> fixer
  reviewer -. "veto" .-> fixer
  sentinel -. "watches" .-> merge
  watchdog -. "watches" .-> merge

  classDef omega fill:#e8f0fe,stroke:#3b6fd8,color:#000
  classDef tirion fill:#fdeee0,stroke:#d9822b,color:#000
  classDef sonarqube fill:#e6f4ea,stroke:#2e8b57,color:#000
  class scout,planner,verify,breaker,push,gate,merge,reporter,sentinel,watchdog omega
  class fixer,reviewer tirion
  class sonar,analyse sonarqube
```

The Omega agents decide by fixed rules, so every decision can be checked against the log. The one exception is the
Planner's order of a round's jobs, which a model ranks inside those rules. Tirion is the only step that writes or
reviews code. [How it works](docs/how-it-works.md) follows one fix through the source files and lists the Omega
primitives the crew uses.

The fork's public pull requests 21 to 40 show this: titles in the form `fix(sonar): <rule> in <file>`, handoff comments
on each pull request, the model-ranked Planner and the real Breaker. Fork PR 40 shows a Reviewer handoff comment.

- [Target fork and the crew's merged pull requests](https://github.com/ewoibuilds/arrow/pulls?q=is%3Apr+is%3Amerged+author%3Aewoibuilds-nightcrew)
- [SonarQube Cloud, the crew](https://sonarcloud.io/summary/overall?id=ewoibuilds_night-crew)
- [SonarQube Cloud, the fork](https://sonarcloud.io/summary/overall?id=ewoibuilds_arrow)
- [Issues the crew fixed on the fork](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&resolved=true&resolutions=FIXED)
- Run logs and Morning Reports: `runs/` in this repository. Each night's folder holds the run log, the Markdown
  Morning Report and the one-page dashboard. Check that a log is whole and unchanged with
  `node dist/src/main.js verify-log`.

## The gate stopped the crew

### On the fork

- The S1481 job (`python:S1481`): attempt 1 pushed a candidate whose SonarQube quality gate failed on 19 Dec at
  11:54 UTC, with a C maintainability rating
  ([attempt 1](https://sonarcloud.io/summary/new_code?id=ewoibuilds_arrow&branch=nightcrew%2FAaKBFMEmJ1DnRdTVV3Le.python_3a_S1481.2ea05511562879d1699ff1151bb27a0a2bb0720b62f0ed0a95a5a4a8b2311813%2Fattempt-1)).
  The Reviewer was skipped. Attempt 2 started with the gate's findings, passed the gate and merged as
  [fork PR 15](https://github.com/ewoibuilds/arrow/pull/15).
- An S1135 job (`python:S1135`) failed the gate on both of its attempts on 18 Dec
  ([attempt 1](https://sonarcloud.io/summary/new_code?id=ewoibuilds_arrow&branch=nightcrew%2FAaKBFME7J1DnRdTVV3Ls.python_3a_S1135.89b607f6cbc6b6fa19d82169f5219dbd3a4badfff7a634da4b43fc5c2fb03a1d%2Fattempt-1),
  [attempt 2](https://sonarcloud.io/summary/new_code?id=ewoibuilds_arrow&branch=nightcrew%2FAaKBFME7J1DnRdTVV3Ls.python_3a_S1135.89b607f6cbc6b6fa19d82169f5219dbd3a4badfff7a634da4b43fc5c2fb03a1d%2Fattempt-2))
  and never merged.
- On the fork, a candidate whose gate fails never merges: its findings go to Tirion for a second candidate, or the job
  is parked and the Morning Report says why.

### On this repository

- [Pull request 4](https://github.com/ewoibuilds/night-crew/pull/4) (connecting the real services): the quality gate
  [failed](https://github.com/ewoibuilds/night-crew/runs/155063226528) with a B security rating on new code (git run by
  name from the PATH). Tirion changed every git run to one absolute path checked at start (commit a1bc57d), and the
  gate passed before the merge.
- [Pull request 13](https://github.com/ewoibuilds/night-crew/pull/13) (a second candidate per job): the quality gate
  [failed](https://github.com/ewoibuilds/night-crew/runs/155476021771) with a critical reliability bug
  (`typescript:S2871`, a sort with no compare function). Tirion fixed it (commit caf03cf), and the gate passed before
  the merge.
- [Pull request 21](https://github.com/ewoibuilds/night-crew/pull/21) (the Morning Report, second version): the
  SonarCloud Code Analysis check [failed](https://github.com/ewoibuilds/night-crew/runs/156009631820) on d42a9e4 with
  two sorts with no compare function (`typescript:S2871`, a reliability bug) and five regular expressions that could
  backtrack (`typescript:S8786`). Tirion fixed them (commit a49e4c2): each sort has an explicit compare, and the voice
  note finds file names, semicolons and trailing marks in code instead.
- [Pull request 25](https://github.com/ewoibuilds/night-crew/pull/25) (the morning briefing read aloud): the
  SonarCloud Code Analysis check failed on 5516b22 with a path traversal finding in the voice script
  (`pythonsecurity:S8707`, a C security rating on new code). Tirion fixed it (commit b57a09a): the script now takes
  bare file names inside its sandbox work folder.
- [Pull request 27](https://github.com/ewoibuilds/night-crew/pull/27) (the real Breaker) was red on its first commit
  3e78c73, with a D reliability rating. The fix 0d3ea8b turned it green, and only then did it merge.

### No way around it

Both repositories have a GitHub ruleset on the default branch that requires a pull request and the SonarCloud Code
Analysis check, with no bypass. The crew's merge step also waits for the Tests and SonarQube checks on the tested
commit.

## Pull the plug

On 21 Dec, in the middle of a fix, the service was killed with SIGKILL at 05:16:13 UTC. systemd started it again at
05:16:44 UTC, 31 seconds later. At 05:16:54 the run log records `crew.resumed` "from step 4 of 17: fix", with `crashed`
true. The job went on to verify, break and analyse, and pushed its branch. A person then created `state/STOP`: the crew
ended with `operator_stop`, and `verify-log` reported 42 files, 4675 lines and "The hash chain is whole."

### Try it yourself

```sh
scripts/pull-the-plug.sh
```

It starts the crew against fake services, kills it with `kill -9` at a random step, starts it again, and prints where it
went on, that it continued the same night with the same window end, and how every job ended. You can choose the point
and the signal:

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

## What we learned

Some of the crew's early pull requests on the fork were wrong, and we say so first. Each one changed what the crew does
now, through the rule table in [`src/config/autonomy.ts`](src/config/autonomy.ts) or the Scout.

- **Fork PR 4**, `python:S6546` in `arrow/factory.py`: the fix used a newer union-type syntax that the library's Python
  3.8 floor does not allow. The table now skips S6546, and any rule whose fix needs Python 3.10 syntax, while
  `TARGET_MIN_PYTHON` is older than 3.10.
- **Fork PRs 10 and 18**, `python:S1192` in `arrow/locales.py`: they replaced repeated locale strings with constants,
  which hurts a translation table, where each language's words should stand on their own. The table now skips S1192 in
  that file. Neither pull request is counted as a fix anywhere in this README.
- **Fork PR 12**, `python:S3776` in `arrow/factory.py`: a complexity refactor of a central function is too big for an
  unreviewed merge. S3776 in a library file is now pr-only: the crew opens the pull request and a person decides.
- **Fork PRs 35 and 36** were duplicates of 25 and 29, the same S1135 issue in `arrow/parser.py`, and a person closed
  them. Since crew PR 30 the Scout makes no job for an issue that already has an open or recently merged pull request
  ([A night in rounds](docs/night-in-rounds.md)). S1135 is pr-only in the table too.
- **Fork PR 26**, `python:S5843` in `arrow/formatter.py`, was closed by a person: it built the same pattern string from
  parts, which hides the regular expression from the analyser without making it simpler. S5843 in a library file is
  pr-only.

## What it does

1. The **Scout** reads the open issues, and the **Planner** picks this round's jobs by safety rules and has a model
   rank them, with a rules-only fallback.
2. For each job, the **Fixer** gets its own worktree and a narrow brief.
3. The **Verifier** runs the guards and the tests. The **Breaker** runs the base's own tests against the base and
   against the change; a test that passed on the base and fails on the change fails the attempt. The candidate is then pushed
   to a branch of its own, the fork's workflow analyses it, the Verifier reads the quality gate for that exact commit,
   and the **Reviewer** can veto.
4. When candidate 1 fails a check or the Reviewer refuses it, and the night's Fixer runs allow one more, candidate 2
   starts from the same base in a new worktree. Its brief says why candidate 1 failed, with candidate 1's diff as data,
   and asks for a different approach. At most two candidates run per job per night; after both fail the job is parked.
5. Before a merge the crew reads main's head. When the branch is not based on it, GitHub's "update a pull request
   branch" merges main into it, only from the tested head. The new head is tested again in a fresh worktree, and the
   crew waits for the gate on that exact commit and for every check run. It merges only that commit.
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
- Run the SonarQube scanner, or any hook of the target repository, on this machine
- Follow an instruction found in text from SonarQube, GitHub or a test run

## Setup

You need **Linux** and **Node 22.18 or later**. The crew finds leftover processes through `/proc`, so it does not run on
macOS or Windows. Use a Linux machine, a virtual machine or WSL2 there.

```sh
npm ci --ignore-scripts
npm run build
node dist/src/main.js doctor
```

Secrets come only from environment variables. `.env.example` lists every name with a placeholder that does not work.
On a machine without the crew's settings, `node dist/src/main.js doctor` reports the missing settings as problems. That
is expected. Every command is listed in [Commands, switches and rules](docs/configuration.md).

Create the file `state/STOP` to stop a running crew after its current step. Ctrl+C and closing the terminal do the same,
with a limit of 60 seconds for the step.

## Reference

- [How it works](docs/how-it-works.md): how one fix travels through the source files, the Omega primitives, and how
  the Planner's model ranks a round
- [A night in rounds](docs/night-in-rounds.md): rounds, pacing, waits, outages, rate limits and the per-night limits
- [The Morning Report](docs/morning-report.md): the report, the night page, Decide this morning, the crew dashboard,
  the story strip and the spoken morning briefing
- [Commands, switches and rules](docs/configuration.md): every command, the switches, the autonomy table, the full rule
  table, the exit codes and the SonarQube setup of the target project
- [The real services](docs/real-services.md): the step order, merging only the tested head, analysis on GitHub, the
  GitHub token, Slack and the probe
- [A real night](docs/run-host.md): host paths, the preflight, how Tirion runs, the checks, the Breaker, the decision
  card, the handoffs on each pull request and the dry run
- [Run it under systemd](docs/systemd.md): the units, install, restarts, a new or continued night, reboot, the Watchdog
  and the nightly timer
- [Built with Tirion](docs/built-with-tirion.md): the sessions that wrote this repository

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

## Known limits

- Every command the crew starts carries an attempt id. A process that drops the id, detaches from its parent and leaves
  the worktree cannot be found.
- A process that uses a worktree without carrying the id, such as your editor, is left alone. The job is then parked as
  `orphan_alive`, so close editors and terminals in `worktrees/` while the crew works.
- A check that starts only after every expected check finished, and whose name main's head does not have, is not
  waited for. A check that main's head has always is.
- A push never forces, so it cannot say "create only" atomically. If someone else created a crew branch name between the
  read and the push, a fast-forward is possible. The names are the crew's own.
- A Slack message can repeat once, when the process dies between Slack's answer and saving the send. A webhook gives no
  way to prevent that.

## AI tools used

- **Tirion** (Sonar): wrote the project code ([sessions, branches and models](docs/built-with-tirion.md)), and is the
  Fixer, the Reviewer and the Planner's ranking model the crew calls at night.
- **Claude models through Tirion**: the Fixer runs Claude Opus 5.5, and the Reviewer and the Planner's ranking Claude
  Sonnet 5.5, through Tirion's Claude plan provider.
- **Claude Code** (Anthropic): code review, test-suite runs and pull request handling. It wrote none of the project
  code.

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
