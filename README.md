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

## At a glance

- The crew's bot merged 40 fork pull requests by itself. 4 of them, all among the first 25, were wrong fixes; a
  reviewer read each diff of the 15 that run 6ab8a2 merged and found no wrong fix: [What merged](#what-merged).
- The SonarQube quality gate on the fork's main read OK after the crew's merges: of the 17 readings after a merge in
  the run logs (19 and 20 Dec), 16 were OK and 1 could not be read in a network outage; the next start read that same
  commit as OK. In run 6ab8a2 (22 Dec), all 15 readings after a merge were OK. The gate passes on this repository's main: [The gate stopped the crew](#the-gate-stopped-the-crew),
  [SonarQube Cloud, the fork](https://sonarcloud.io/summary/overall?id=ewoibuilds_arrow),
  [SonarQube Cloud, the crew](https://sonarcloud.io/summary/overall?id=ewoibuilds_night-crew).
- Three 8-hour runs, 642e9f, 601cd1 and 6ab8a2, with no person acting on the crew or the fork; 6ab8a2 merged 15
  pull requests: [The runs](#the-runs).
- Killed with SIGKILL in the middle of a fix, the service was running again 31 seconds later and went on from the step
  it was on: [Pull the plug](#pull-the-plug).
- The crew sends a summary to Slack every hour, and a critical message as soon as it records one:
  [What the crew sends to Slack](docs/slack.md).

## Evidence

- Night page and crew dashboard: https://ewoibuilds.github.io/night-crew/runs/ opens the crew dashboard, with links to
  each night page from there.
- Run logs and Morning Reports: the `runs/` folder in this repository. Check that the
  log chain is whole and unchanged with `node dist/src/main.js verify-log`: it checks the hash chain of the run log and
  each file against its pin in `runs/manifest.json`.
- [Fork PR 15](https://github.com/ewoibuilds/arrow/pull/15) merged only on its second attempt, after the SonarQube
  quality gate failed the first: [The gate stopped the crew](#the-gate-stopped-the-crew).
- The service was killed with SIGKILL in the middle of a fix and picked up from its last step:
  [Pull the plug](#pull-the-plug).
- What the crew sends to Slack, with screenshots of real messages from two runs:
  [What the crew sends to Slack](docs/slack.md).

## The runs

One row per run that has a Morning Report in `runs/`, except a start that a person stopped within minutes, before any
job began. The run id is the last six characters of the full id in the
run log. Times are UTC; the reports themselves show EAT (UTC+3). "Ran" is the time from the first start to the last
stop, and "down" is the part of it when the process was not running.

| Run | Start (UTC) | Ran | Merged by the crew | Held for a person | How it ended | Page |
|---|---|---|---|---|---|---|
| 66e1aa | 18 Dec 16:30 | 8 h, 2 h 33 min of it down | 3 (2, 3, 4) | 0 | The night window closed | [2026-12-18/morning-report.md](https://ewoibuilds.github.io/night-crew/runs/2026-12-18/morning-report.md) |
| fd055c | 19 Dec 08:40 | 8 h | 10 (11 to 20) | 0 | The night window closed | [2026-12-19/morning-report.md](https://ewoibuilds.github.io/night-crew/runs/2026-12-19/morning-report.md) |
| c91f09 | 20 Dec 07:47 | 8 h, 2 h 00 min of it down | 7 (21, 23, 27, 28, 30, 32, 34) | 11 (22, 24, 25, 26, 29, 31, 33, 35, 36, 37, 38) | The night window closed | [2026-12-20/morning-report-2026-12-20T07-47-33Z-c91f09.html](https://ewoibuilds.github.io/night-crew/runs/2026-12-20/morning-report-2026-12-20T07-47-33Z-c91f09.html) |
| 642e9f | 20 Dec 15:50 | 8 h | 0 | 0 | The night window closed | [2026-12-20/morning-report-2026-12-20T15-50-14Z-642e9f.html](https://ewoibuilds.github.io/night-crew/runs/2026-12-20/morning-report-2026-12-20T15-50-14Z-642e9f.html) |
| 1bbea1 | 21 Dec 05:14 | 6 min, 2 min of it down | 0 | 0 | A person stopped it with the kill switch | [2026-12-21/morning-report-2026-12-21T05-14-43Z-1bbea1.html](https://ewoibuilds.github.io/night-crew/runs/2026-12-21/morning-report-2026-12-21T05-14-43Z-1bbea1.html) |
| 601cd1 | 21 Dec 05:28 | 8 h | 0 | 1 (40) | The night window closed | [2026-12-21/morning-report-2026-12-21T05-28-47Z-601cd1.html](https://ewoibuilds.github.io/night-crew/runs/2026-12-21/morning-report-2026-12-21T05-28-47Z-601cd1.html) |
| 16f4bf | 21 Dec 19:57 | 8 h | 0 | 0 | The night window closed | [2026-12-21/morning-report-2026-12-21T19-57-01Z-16f4bf.html](https://ewoibuilds.github.io/night-crew/runs/2026-12-21/morning-report-2026-12-21T19-57-01Z-16f4bf.html) |
| 6ab8a2 | 22 Dec 04:35 | 8 h | 15 (42 to 53, 55 to 57) | 1 (54) | The night window closed | [2026-12-22/morning-report-2026-12-22T04-35-08Z-6ab8a2.html](https://ewoibuilds.github.io/night-crew/runs/2026-12-22/morning-report-2026-12-22T04-35-08Z-6ab8a2.html) |

The merged column adds up to 35. Run 71c6fe, which has no row, merged the other 5 of the 40 in
[What merged](#what-merged). By run, from the `merge` lines of the run logs: 66e1aa merged 2, 3 and 4; 71c6fe merged 5,
7, 8, 9 and 10; fd055c merged 11 to 20; c91f09 merged 21, 23, 27, 28, 30, 32 and 34; 6ab8a2 merged 42 to 53 and 55
to 57.

- Runs 642e9f and 601cd1 each ran 8 hours with no person acting on the crew or the fork, and each stopped by itself
  when its window closed. In 642e9f the Scout read 142 open issues and found no job the rules allowed, so nothing was
  attempted. In 601cd1 one pull request (40) was held for a person and one job was parked after its candidates failed.
  A night that merges nothing because the rules allow nothing is the crew working as designed.
- 6ab8a2 ran 8 hours with no person acting on the crew or the fork, and stopped by itself when its window closed. It
  used up its 15 merges at 12:07, and SonarQube's count went from 134 open issues to 119. It held pull request 54
  (`python:S1135`, pr-only by policy) for a person and parked one job as a conflict
  ([What each night taught us](#what-each-night-taught-us)).
- 16f4bf also ran 8 hours with no person acting on the crew or the fork and stopped by itself when its window closed,
  but it attempted nothing: the idle night in [What we learned](#what-we-learned).
- 66e1aa: a person stopped it with the kill switch at 16:39, 18:00 and 23:49, and it stopped by itself as `fatal` at
  17:01 and 18:08, both times over Tirion's permission settings. After each stop the log shows a start
  that continued the same run (16:59, 17:54, 18:05, 19:03 and 00:10 on 19 Dec). The log does not show who started it
  again. The run ended when its window closed at 00:30 on 19 Dec.
- fd055c ran without a stop until its window closed. It used up its 10 merges at 15:57.
- c91f09 stopped by itself at 12:06 as `circuit_open`: 3 jobs in a row got no usable answer from an outside service.
  The log shows a start that continued the same run at 14:07. The log does not show who started it again. The run
  ended when its window closed at 15:47.
- 1bbea1: the log records a crash during a fix, then a start at 05:16 that continued the same run from step 4 of 17
  (fix). The run log does not show who started it again; [Pull the plug](#pull-the-plug) describes this test. A person
  stopped it with the kill switch at 05:20.
- Run 71c6fe ran from 19 Dec 00:30 to 08:30 and ended when its window closed. Its log is in `runs/2026-12-19/`, but it
  has no Morning Report in `runs/`, so it has no row. The log shows it merged pull requests 5, 7, 8, 9 and 10.
- A person merged fork pull request 6, a CI change, at 01:18 on 19 Dec. That time is inside the window of run 71c6fe.

### What merged

On the fork, the crew's bot account `ewoibuilds-nightcrew` merged 40 pull requests by itself: 2, 3, 4, 5, 7 to 21, 23,
27, 28, 30, 32, 34, 42 to 53 and 55 to 57 ([the bot's merged pull requests](https://github.com/ewoibuilds/arrow/pulls?q=is%3Apr+is%3Amerged+author%3Aewoibuilds-nightcrew);
the search filters by author, not by who merged, so it can also show pull requests the crew opened and a person
merged). 4 of the first 25 are the wrong fixes described in [What we learned](#what-we-learned): 4, 10, 12 and 18, so
the first 25 are not 25 correct fixes. The other 15, 42 to 53 and 55 to 57 from run 6ab8a2, each change `typing.Union`
hints to the `|` form (`python:S6546`); a reviewer read each of their diffs and found no wrong fix. 8 more pull requests that the crew opened and held for a person were merged by a person on
21 Dec between 04:08 and 04:09: 22, 24, 25, 29, 31, 33, 37 and 38. A person closed 3 without merging: 26, 35 and 36.
1 is open and held for a person: 40. Run 6ab8a2 held 54 (`python:S1135`) for a person. Pull requests 1, 6 and 39 are CI or setup changes by a person, not crew fixes.

## What each night taught us

One row per run in [The runs](#the-runs). Times are UTC.
"What changed afterwards" lists only changes that this repository shows, by crew pull request and commit; a blank cell
means none could be shown.

| Night | What happened | What changed afterwards |
|---|---|---|
| 66e1aa, 18 Dec | It stopped by itself as `fatal` at 17:01 ("The Reviewer cannot run: Tirion asked for a permission it may not ask for") and at 18:08 ("Tirion denied a permission in 3 jobs in a row"). A person stopped it three times with the kill switch. Every start continued the same night with its old window, the last at 00:10 with 20 minutes of it left. It merged 2, 3 and 4; 4 was a wrong fix. | [Crew PR 10](https://github.com/ewoibuilds/night-crew/pull/10) ([9a75093](https://github.com/ewoibuilds/night-crew/commit/9a75093)), merged at 17:54: a denied permission parks the job instead of stopping the night. [Crew PR 11](https://github.com/ewoibuilds/night-crew/pull/11) ([6658467](https://github.com/ewoibuilds/night-crew/commit/6658467)), merged at 19:03: the Fixer no longer asks, and a denied ask is recorded. [Crew PR 20](https://github.com/ewoibuilds/night-crew/pull/20) ([cb4a792](https://github.com/ewoibuilds/night-crew/commit/cb4a792)): the rule table skips `python:S6546` while the target allows Python older than 3.10. [Crew PR 31](https://github.com/ewoibuilds/night-crew/pull/31) ([79d16dc](https://github.com/ewoibuilds/night-crew/commit/79d16dc)): `fatal` and the kill switch finish the night, and the next start opens a new one with a full window ([Run it under systemd](docs/systemd.md)). |
| fd055c, 19 Dec | It merged 10 pull requests, 11 to 20, and used up its 10 merges at 15:57. Fork PR 15 merged on its second attempt, after the gate failed the first. 12 and 18 were wrong fixes. A person signed in again on the run host at about 10:15, so its unattended stretch was about 6 h 20 min, not 8 h. | [Crew PR 20](https://github.com/ewoibuilds/night-crew/pull/20) ([cb4a792](https://github.com/ewoibuilds/night-crew/commit/cb4a792)): the rule table skips `python:S1192` in `arrow/locales.py`, and `python:S3776` in a library file is pr-only ([Commands, switches and rules](docs/configuration.md)). |
| c91f09, 20 Dec | It merged 7 and held 11 for a person. At 11:47 SonarQube gave no answer (`ETIMEDOUT`) after pull request 32 merged, so the crew held merges, and the log said main's gate "is no analysis in time". At 12:06 it stopped as `circuit_open`; a start at 14:07 continued the same night. Pull requests 35 and 36 repeated 25 and 29. | [Crew PR 29](https://github.com/ewoibuilds/night-crew/pull/29): GET and HEAD are retried after a network failure or a 502, 503 or 504 ([522911e](https://github.com/ewoibuilds/night-crew/commit/522911e)); a SonarQube or GitHub outage is waited out with growing probes, and a gate that gave no answer is called one that "could not be read" ([cc2f2b8](https://github.com/ewoibuilds/night-crew/commit/cc2f2b8)); the crew lifts its own merge hold when main's gate reads OK again ([2d28fbd](https://github.com/ewoibuilds/night-crew/commit/2d28fbd)); a tripped circuit cools down for 20 minutes instead of ending the night ([ec6205d](https://github.com/ewoibuilds/night-crew/commit/ec6205d)). See [A night in rounds](docs/night-in-rounds.md). [Crew PR 30](https://github.com/ewoibuilds/night-crew/pull/30) ([559ac45](https://github.com/ewoibuilds/night-crew/commit/559ac45)): no new job for an issue that has an open or recently merged pull request. |
| 642e9f, 20 Dec | 8 h with no person acting on the crew or the fork. The Scout read 142 open issues and found no job the rules allowed, so nothing was attempted. | |
| 1bbea1, 21 Dec | The pull-the-plug test: killed with SIGKILL during a fix, started again by systemd 31 seconds later, and continued from step 4 of 17 (fix). A person stopped it with the kill switch at 05:20. | |
| 601cd1, 21 Dec | 8 h with no person acting on the crew or the fork. 0 merges; pull request 40 was held for a person, and a `python:S5843` job was parked after every candidate failed. | |
| 16f4bf, 21 Dec | Started at 19:57 with an 8 h window, ran 8 h 00 min with no person acting on the crew or the fork, and stopped by itself when its window closed. It attempted nothing: 134 open issues before and after, 0 merges. Cause: 62 `python:S6546` issues were skipped earlier, while the fork required Python 3.8 or later. After the target was raised to Python 3.10 ([crew PR 40](https://github.com/ewoibuilds/night-crew/pull/40)), their jobs stayed in the terminal `SKIPPED` state, because a job key is the issue key, the rule and the file hash, and none of them changed. The crew has no step that reopens a skipped job. A person reopened the jobs with a one-off script before the next run. | |
| 6ab8a2, 22 Dec | The first run after a person reopened the 62 skipped `python:S6546` jobs. Started at 04:35 with an 8 h window, ran 8 h with no person acting on the crew or the fork, and stopped by itself when its window closed. It merged 15 pull requests, 42 to 53 and 55 to 57, all `python:S6546` changes from a `Union` hint to the `\|` form, and used up its 15 merges at 12:07. Main's gate read OK after every merge (15 of 15). A reviewer read each of the 15 diffs and found no wrong fix. Open issues went from 134 to 119. Pull request 54 (`python:S1135`) was held for a person by policy. One `python:S6546` job in `arrow/api.py` was parked as a conflict: the reopened job reused its branch name, which still existed on the fork from an attempt in run 66e1aa on 19 Dec (commit e71d5d2), so the push was not a fast forward. The fix is to delete stale crew branches on the fork before reopening jobs. Cost: $3.45 at API prices. | |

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
  3.8 floor does not allow. The table skips S6546, and any rule whose fix needs Python 3.10 syntax, while
  `TARGET_MIN_PYTHON` is older than 3.10. The fork now requires Python 3.10 and `TARGET_MIN_PYTHON` is 3.10, so
  the table no longer skips these issues. The jobs it had already skipped stayed skipped until a person reopened them
  (the idle night below).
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
- **Fork PRs 16, 21 and 27**, `python:S5778` in `tests/test_arrow.py`: three merged pull requests each say they fix
  the same SonarQube issue,
  [AaKBFL-FJ1DnRdTVV3Ja](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFL-FJ1DnRdTVV3Ja). Pull request 21 names line 683 and pull request 27 names line
  688. We have not established why SonarQube kept the key open. So 25 merges are fewer than 25 distinct issues. All
  three merged before crew PR 30. Now the Scout makes no job for an issue key that has an open pull request or one
  merged less than 24 hours ago ([A night in rounds](docs/night-in-rounds.md)), and an attempt fails when it leaves a
  new SonarQube issue in its file ([The real services](docs/real-services.md)).
- **The idle night, run 16f4bf**: a policy skip is terminal, so lifting a policy does not bring the skipped issues
  back. After the target was raised to Python 3.10, 62 `python:S6546` jobs skipped under the old target stayed
  `SKIPPED`, and the 8-hour run attempted nothing ([What each night taught us](#what-each-night-taught-us)). It ran
  8 hours with no person acting on the crew or the fork, but it is not counted as a successful run. A person reopened
  the jobs with a one-off script before the next run, 6ab8a2, which merged 15 `python:S6546` fixes. The crew does not
  reopen jobs itself.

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
- A job the rule table skipped stays skipped when the rule is lifted later: the crew has no step that reopens it.
- A reopened job reuses its branch name. If that branch still exists on the fork from an earlier attempt, the push is
  not a fast forward and the job is parked as a conflict, as one job was in run 6ab8a2. Delete stale crew branches on
  the fork before reopening jobs.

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
