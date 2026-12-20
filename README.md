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
reviews code.

- [Target fork and the crew's merged pull requests](https://github.com/ewoibuilds/arrow/pulls?q=is%3Apr+is%3Amerged+author%3Aewoibuilds-nightcrew)
- [SonarQube Cloud, the crew](https://sonarcloud.io/summary/overall?id=ewoibuilds_night-crew)
- [SonarQube Cloud, the fork](https://sonarcloud.io/summary/overall?id=ewoibuilds_arrow)
- [Issues the crew fixed on the fork](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&resolved=true&resolutions=FIXED)
- Run logs and Morning Reports: `runs/` in this repository. Each night's folder holds the run log, the Markdown
  Morning Report and the one-page dashboard. Check that a log is whole and unchanged with
  `node dist/src/main.js verify-log`.

### SonarQube checks our own code too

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
- On the fork, a candidate whose gate fails never merges: its findings go to Tirion for a second candidate, or the job
  is parked and the Morning Report says why.

### How one fix travels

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

### Omega in this crew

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

On a machine without the crew's settings, `node dist/src/main.js doctor` reports the missing settings as problems. That
is expected.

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

## A night in rounds

A night is a series of rounds of scout, plan and jobs. When the jobs of a round have ended, the next round starts. The
night ends when its window closes, when the operator stops it, on a refused credential, when Tirion denies a permission
in three jobs in a row, on the crew's own crash-loop guard, or on an error that cannot be explained (a broken
invariant). Running out of work or of a limit does not end it, and neither does an outage of SonarQube or GitHub.
Counting never ends it either: when an outside service that answers still gives three jobs in a row no usable answer
(for example three gate readings whose analysis did not arrive in time because a CI queue is slow), the crew writes
`circuit.cooldown` (reason, minutes), starts no job for `circuitCooldownMs` (20 minutes, never past the window), starts
the count again and carries on. The Morning Report counts that time apart from working time.

- **One job per file in each round.** After a merge the file has changed, so the other issues in that file are planned
  in a later round, against the new file.
- **A full round is not a skip.** A job without room stays open and is planned in a later round or on a later night.
  Only a denied path or a risk over the limit skips a job.
- **The right analysis.** After a merge, the Scout waits for SonarQube to analyse the head of main, up to the gate
  deadline. After the deadline it plans only files that are the same in the analysed commit and on main.
- **One pull request per issue.** A job key holds the file's hash, so an issue whose file changed is a new job. Before
  the Scout makes one, it looks at every job of the same issue key. When one is PR_OPEN, held for a person with its pull
  request still open, or merged less than 24 hours ago (SonarQube may list a fixed issue until its next analysis), no
  job is made: the Scout writes `scout.known` with the issue, the earlier job and its pull request, and the round counts
  it under `already_has_pr`. GitHub is asked only about a held job's pull request; no answer counts as open. A pull
  request closed without a merge lets a new job start. The same check runs before a job's push and before it opens its
  pull request: a job whose issue is already covered ends SUPERSEDED ("another pull request already covers this
  issue"), nothing is pushed or opened, and a branch it already pushed is deleted. The Morning Report, the dashboards
  and the hourly Slack summary count these as "already had a pull request", never as parked or failed; Slack names the
  count only when it is above zero.
- **Pacing.** The night's limits are spread over its window. For each limit, the share allowed so far is
  `ceil(limit * elapsed / window)`, at least 1. A new job starts only when every count is below its share. Otherwise the
  crew writes `round.wait` and waits for the next share. With the starting limits, a new job can start about every 13
  minutes and a merge comes at most every 32 minutes.
- **Nothing to do.** When a round finds no job, the crew writes `crew.idle` and scouts again after `idleRescanMs`.
- **No answer for the scout or plan.** When SonarQube or GitHub gives no usable answer to the scout or the plan, the
  crew writes `scout.wait` with the error and the next try, and tries the same round again after 1, 2, 4 and 8 minutes,
  then every 15 minutes (`scoutRetryMs`), while the window is open. This never ends the night.
- **The model cannot be reached.** A Fixer or Reviewer run that ends without success before the model answered any
  request (no model step, no token count, a `failed` event) is `model_unavailable`. So is a failed run, even after
  model steps, whose `failed` event carries Tirion's words for a Claude plan whose usage limit is reached ("quota
  exhausted; resets in", "the stated reset ... has passed", "out of quota") or whose sign-in lapsed ("Claude Code isn't
  signed in", "not a Claude plan"); the reason names the limit or the sign-in in the crew's own words. In each case
  the attempt is discarded as not
  started, the job goes back to PLANNED and no Fixer run is counted. Such a return never counts toward the circuit and
  is never a failure of the rule in the outcomes memory, so an outage cannot push a rule toward a skip. The crew
  starts no job and probes the model every `modelProbeMs` (one model request with the Fixer's model, in a throwaway
  folder, with the Reviewer's sandbox and flags), then goes on from the next job. The same probe runs once before the
  first scout. The Morning Report says "Model unreachable: <minutes>, from <first> to <last> (UTC)" and counts the
  outage as a critical item. A job returned twice in a row while the one probe between reached the model is parked as
  `model_refused` (not critical, no new outage), and the night goes on with the next job; its report line says the
  model answered the probe but not that job.
- **SonarQube or GitHub does not answer.** A GET or HEAD that fails at the network level or with 502, 503 or 504 is
  tried up to 3 more times with backoff and full jitter (about 2, 8 and 20 s caps), never past its deadline or a stop;
  a POST, PUT, PATCH or DELETE is never sent twice. When a job still gets no answer, it keeps its state and its last
  checkpoint (a pushed branch or an open pull request stays) and an outage of that service starts: `outage.started`,
  one plain Slack message, no new job and no merge. The crew probes the service with one cheap GET after about 1, 2, 5,
  10, then every 15 minutes, with jitter and never past the window. The first answer writes `outage.ended` (service,
  start, end, minutes, probes) and the job goes on from where it stopped. A refusal (4xx) or an answer that was read and
  was bad parks the job as before. An outage never counts toward the circuit's cool-down; a job that gets no answer again right
  after the service answered the probes is parked and does count. An outage that lasts to the window's end ends the
  night with `window_closed`. If main's gate could not be read after a merge (no answer or no analysis in time), the
  crew holds merges with its own text in `state/HOLD_MERGES`; after an outage it reads main's gate again and lifts only
  that hold, with `merges.released_by_crew`, when the reading is complete and OK for main's current head. A red hold,
  the start-of-night hold and a file a person wrote stay.
- **A rate limit.** Each wait for a rate limit (403 or 429 with `Retry-After` or `x-ratelimit-reset`, or GitHub's
  minute for a secondary limit) is one `http.limited` line: service, method, path without its query, status, wait in
  seconds and the header that set it. A service still limited after 3 waits, or asking for a wait over 300 s, is an
  outage of that service as above, except that the first probe waits for the reset time the headers named. The job
  keeps its state and is never parked for a limit, however often it comes back, and a limit never counts toward
  the circuit's cool-down.
- **A merge with no clear answer.** When a merge (or the opening of a pull request) got no clear answer and the job was
  parked with that intent still open, the crew asks GitHub again at the start of each round, and only asks: the call is
  never sent again. A pull request merged at the tested head makes the job MERGED with GitHub's merge commit, after the
  same check of main's gate as any merge. A pull request that exists is recorded on the job, which stays parked.
  Anything else leaves the job parked and resolves the intent. No answer leaves both for the next round. Each check is
  one `intent.reconciled` line.
- **Limits.** Once a limit is used up, no new job starts and the crew watches until the window closes. The stop note
  names every used-up limit and when it was reached. The counts come from the database, so a restart resets nothing.
  The window also counts from the start of the run in the database.

Every wait is cut short by a stop request or the end of the window. The heartbeat, the Sentinel and the kill switch keep
working while the crew waits. Every `aliveMs` the Sentinel writes `crew.alive` with the round, the active job and its
state, and the job counts, so a quiet stretch still has lines and a quiet hour still has its own file. All of these live
in `src/config/limits.ts`.

The Sentinel also watches the active job's last change. When it has not moved for `stepTimeoutMs` plus 10 minutes, it
writes one critical `job.stalled` line (one Slack message per job and step). At twice that age, the crew stops with
`stalled`, exit 5, and systemd restarts it from the last checkpoint. The crew's own waits (pacing, an idle round, the
scout's retry, a model outage, an outage of SonarQube or GitHub) never count: none while one lasts, and the age counts from its end.

The limits:

| Setting | Starting value |
|---|---|
| Jobs per night | 36 |
| Fixer runs per night | 72 |
| Pull requests per night | 25 |
| Merges per night | 15 |
| `idleRescanMs` | 30 minutes |
| `scoutRetryMs` | 1, 2, 4, 8, then 15 minutes |
| `modelProbeMs` | 10 minutes |
| `aliveMs` | 5 minutes |
| `maxWastedShare` | 0.5 |

### The Morning Report

The Reporter writes the Morning Report from the run log alone, never from the store or a service, at every stop.
The stop also writes the story strip, the morning briefing and the crew dashboard `runs/index.html`. Each
run has its own two files, `runs/<date>/morning-report-<run id>.md` and `runs/<date>/morning-report-<run id>.html`,
the date being the UTC date the run started, so two runs on one date no longer overwrite each other.
`node dist/src/main.js report --run <run id>` writes both again from the log.

**Notes from the team.** After a night, a person can write `runs/<date>/operator-notes.md` beside that night's report
(the same UTC date folder), for example to say the host was restarted by hand or a service was down for a drill. The
next report written for a run in that folder (at the stop, or with `report --run <run id>`) shows the note under "Notes
from the team", right after Needs you, on the Markdown report, the night page and in Slack. The note is outside text and
is filtered like other outside text: links are removed, then everything but letters, digits, spaces and basic
punctuation, all on one line, at most 600 characters. A note that exists but has nothing left after the filter is still
shown as a note. With a note, Night health never says "No interruptions", and the report's facts record `operatorNote:
true`. The note applies to every run whose report sits in that date folder.

Each night also gets a story strip and a short spoken morning briefing. The strip, `runs/<date>/comic-<run id>.svg`, has 4 to 6
panels in time order (the start, the first merge, the worst moment if there was one, a long pacing wait, the end with
the totals), chosen by fixed rules from the report's facts. Every time, number and name comes from the log and every
other word is a fixed phrase, picked by the run id, so one night is always drawn the same. It is plain shapes and
escaped text, with no script and no link, shown as a storyboard titled "Last night, in five frames" (with the real
frame count) on the night page and on `runs/index.html`, a caption under each frame and a text version, "Read the
frames", below it. The morning briefing, `runs/<date>/morning-report-<run id>.wav` with its transcript
`morning-report-<run id>-voice.txt`, is described [below](#the-morning-briefing). The night page shows it right under
the strip: its length when the WAV header gives it, the player, a download link and the transcript under "Read the
briefing"; the Slack report names it.

Both pages open with a night-blue band holding the title, the opening sentence, one status chip and four key figures,
then a sticky row of anchor links (no script) and a skip link to the content. The night page reads Summary, Story,
Timeline, Agents, Jobs, Rules, Controls, Changes; the crew dashboard reads Tonight, Trends, History, Rules, Controls.

The report opens with one plain sentence about the night: how many fixes merged, how many jobs were parked and
whether anything needs you. It says "fixed <n> SonarQube issues" only when SonarQube's after count was read and shows at
least <n> fewer open issues than the before count; otherwise it says "merged <n> fixes; SonarQube shows <k> fewer open
issues", or that the after count was not read. When Decide this morning holds a serious flag, the sentence never says nothing needs you: it
names the flag as one thing to check, or counts them. A night with nothing merged says so first and gives the main reason; a night with a
critical item leads with it; a night cut short leads with why it stopped. Then, in this order:

- **Needs you**: critical items, pull requests held for a person (with links), parked jobs whose reason needs a
  person, model outages that did not end and a red main gate, most urgent first. "Nothing needs you" when empty.
- **What went wrong**, before the wins on purpose: parked jobs by reason in plain words, candidates that failed and
  why, model outages and their length, restarts ("03:12 the process stopped. 03:13 picked up again from step 4 of
  6."), log repairs and limits that ended work early. When nothing went wrong it says so, with the closest call.
- **Done**: each merged fix with the rule in plain words and links to the pull request, the commit and the SonarQube
  issue.
- **What went well**, **Sign-offs** (one fixed line per role from the steps that ran; a skipped step is never counted as work), **Night health**,
  **Tokens and value**, **SonarQube before and after** and **Follow-ups** (fixed rules, for example an issue parked
  twice, or a long model outage).

Links are built only from values that pass a pattern check and from `NIGHTCREW_GITHUB_REPO` and
`NIGHTCREW_SONAR_PROJECT`. A value that fails its check gets no link and is never printed raw. The Slack message
carries the same opening sentence and puts Needs you first; that part is never cut to fit, and the message names the
dashboard file.

The dashboard is one self-contained HTML page of the same night: the opening sentence, key figures, Needs you, a
timeline of merges, parks, critical items, waits, outages and restarts, every change in a table, the sign-offs, tokens
and value, follow-ups, and the run id with the last log hash and the `verify-log` command. It has no script and makes
no request: inline CSS, inline SVG and a Content Security Policy that blocks everything else. Every value is
HTML-escaped, links go only to the fork on GitHub, SonarQube Cloud and the rules site, each status has a word as well
as a colour, and a figure the log does not hold reads "not recorded". It works in light and dark mode and on a phone.
Like the Markdown report, it is not pinned in `runs/manifest.json`, which pins the log files.

The night page also answers "what do I decide this morning?". Right under the opening sentence, **Decide this
morning** holds one card per flag, most urgent first: a critical line, a red gate on main or an early stop (critical),
a held pull request or a long model outage (serious), a group of parked jobs (serious or warning, by reason), a rule
suggestion (warning). Each card has a level chip with an icon and a word, what happened, what to do and a link where
there is one. A night with nothing to decide shows one card: "Nothing needs you. Go get coffee." Below it come the
charts, each with a "Show the numbers" table and a tooltip on every mark: **Agent lanes** (one row per role, each job a
span, a thin line where one role hands a job to the next, restarts and outages across all rows), **How the jobs ended**
(one stacked bar), **Why jobs were parked** (bars by reason), the **Rule scorecard** (jobs tried, jobs skipped, merges,
parks, Reviewer refusals, gate fails, a success bar and the rule's mode now) and **SonarQube before and after**. **Switches** shows the crew
(running, stopped, or `state/STOP` present), the merge switch (`state/HOLD_MERGES`, and whether the crew turned it on
after a red gate on main), the schedule (read on the host with `systemctl --user is-enabled night-crew.timer`, so the
page does not say) and the mode of each kind of change, each with the command a person runs. The page runs none of them: it has no
form and no button. The crew writes a `switches.read` line at every start and whenever it finds `state/STOP` or
`state/HOLD_MERGES` came or went, so the page reads the switches from the log.

Rule suggestions use fixed thresholds and are never applied; the table in `src/config/autonomy.ts` decides. Two or
more parked jobs of one rule in one file suggest pr-only for that rule there. Two or more Reviewer refusals suggest a
person reads the next fix of that rule. Three or more jobs of a rule, all merged with no refusal and no gate fail, say
the rule works well and its mode can stay.

Success counts only jobs that were tried: a job with at least one Fixer attempt. A job skipped by policy or by the
limits, or superseded before a Fixer run, is in the Skipped column and is not a failure; a rule with no tried job reads
"skipped by policy" or "not tried" instead of 0%. Three or more failed candidates in a row with the same exit code make
a serious flag ("check the model sign-in before tonight") and a rough night.

The **crew dashboard**, `runs/index.html`, covers every run under `runs/`: dry runs (the `runs/dry-run` folder and any
kept copy such as `runs/dry-run.1`) and runs shorter than two hours included, each with a chip that says which. It
opens with the latest night's sentence and its flags, then totals across nights (nights run, fixes merged, issues
removed, merge success over tried jobs, cost per merged fix, critical lines), four small trend charts labelled with each
night's local start (SonarQube open issues at the start, merged, parked, cost per merged fix; dry runs left out), the
history grouped by the local day each run started, newest first, with a status chip, the short run id and links to
each night's page and Markdown report, the latest switches (the rule table folded under "Rule modes"), and the rule
scorecard summed over nights beside the mode the rule table gives
each rule now, so a person sees where the table and the evidence differ. Each log is checked with the same hash chain
check as `verify-log`; a night whose log does not verify is listed with a red "log does not verify" chip and no
figures. The Reporter rewrites the crew dashboard after every Morning Report; if that fails, the crew logs a warning
and the night's report stands. At every stop, after the run log is closed, the crew writes `runs/index.html` once more
from the whole log, dry runs included; if that write fails, the old page stays and one line goes to stderr. `node dist/src/main.js dashboard` rebuilds it at any time. It is derived, so neither
the hash chain nor the manifest holds it, and `verify-log` does not read it.

Open the dashboard: https://ewoibuilds.github.io/night-crew/runs/

The Morning Report shows the number of rounds, the time spent working, waiting for pacing, waiting for SonarQube or
GitHub to answer the scout or plan, idle and down, and which
limits were used up. Its section "Tokens and value" gives the tokens of the Fixer and the Reviewer, the tokens per job
outcome and per merged fix, SonarQube issues removed per 100,000 tokens, and a verdict. The night is "Worth it" when at
least one fix merged, at most `maxWastedShare` of the tokens went to jobs that did not merge, and every run reported a
token count. When some runs did not, the share says it rests on the runs with a token count ("2 of 3 runs"), and the
verdict reads "Looks worth it from 2 of 3 runs with a token count". A run that reports no token count is named, and its
tokens are never guessed. Next to the tokens, each line gives Tirion's own cost estimate as
"estimated $0.15 at API prices", or "estimated $0.10 at API prices for 2 of 3 runs" when only some runs reported one.
A subscription can cover those runs, so the estimate is not money spent.

### The morning briefing

The morning briefing is a short spoken handover of the night: the crew's agents talking like a team handing over a
shift, each in its own voice. The Reporter greets you and reads the headline, each role says what it did in the first
person ("Scout here. I read 164 open issues and picked 7 worth doing.", "Tirion. 6 attempts, 5 passed every check."),
and the Supervisor signs off from the same flags as the headline: "Nothing needs you this morning. Go get a coffee."
only when nothing needs a person, otherwise how many things to check and the first. It is 5 to 8 short lines, at most
900 characters, from the same facts as the report, reduced to letters, digits and plain punctuation, with file paths
read as their file name and no ids or hashes.

| Agent | Voice | Agent | Voice |
|---|---|---|---|
| Reporter | `af_heart` | Verifier | `am_adam` |
| Scout | `am_michael` | Breaker | `am_puck` |
| Planner | `am_eric` | Supervisor | `af_bella` |
| Fixer (Tirion) | `bm_george` | Watchdog | `bm_lewis` |
| Reviewer (Tirion) | `bf_emma` | Sentinel | `bf_isabella` |

[Kokoro](https://github.com/thewh1teagle/kokoro-onnx) reads it offline, on the run host. `voice/speak.py` runs with
the voice venv's python and `-I` inside `scripts/sandbox.sh`: no network, an empty environment, a blank home, and only
the venv, the model folder and `voice/` bound read-only. It reads one JSON file the crew writes and writes one mono
16-bit WAV at 24 kHz. It allows only the voices above, at most 40 lines of at most 600 characters, and checks both model
files against `voice/SHA256SUMS` before it loads them; the crew checks them too before it starts the script. The call
runs through `nice` with a 5-minute limit.

When the voice venv, the model files or `voice/speak.py` are missing, the model files do not match, or Kokoro fails,
ffmpeg's flite filter reads the briefing once instead (`/usr/bin/ffmpeg`, or `NIGHTCREW_FFMPEG`, without a shell,
through `nice`, a 60-second limit per call, only `PATH` and `LANG` set). When that fails too, the briefing is skipped.
The log gets one `report.voice` line: `written` with the engine (`kokoro` or `flite`, and why Kokoro stood down when
flite read it), or `skipped` with the reason. Nothing about the briefing changes the report, the stop, the exit code or
Slack beyond naming the file. The transcript's small print says which engine made it ("voices made offline by Kokoro").

**Licences.** kokoro-onnx is MIT, the Kokoro model is Apache 2.0. espeak-ng (GPLv3) turns text into phonemes; it is
installed inside the voice venv and run as a separate program, and it is not shipped in this repository. None of them
is an npm dependency.

**Host setup.** Make the voice venv from the hash-pinned lock file, wheels only, with uv:

```sh
uv venv --python 3.12 ~/venvs/voice
uv pip install --python ~/venvs/voice/bin/python --require-hashes --only-binary :all: -r voice/lock-voice.txt
```

Put `kokoro-v1.0.int8.onnx` and `voices-v1.0.bin` from the kokoro-onnx release `model-files-v1.1` in
`~/venvs/voice-models` (or `NIGHTCREW_VOICE_MODELS`), then check them from that folder:

```sh
cd ~/venvs/voice-models && sha256sum -c ~/night-crew/voice/SHA256SUMS
```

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

| Command | What it does |
|---|---|
| `node dist/src/main.js doctor` | Checks Node, the lock, free disk and available memory (`MemAvailable` in `/proc/meminfo`), and names missing variables |
| `node dist/src/main.js verify-log` | Checks the hash chain of the run log in `runs/` and each file against its pin in `runs/manifest.json`. The crew pins every file when it closes the log, the newest included. After a crash, or while a crew runs, it says that the newest file is not pinned. That is a note, not a broken chain |
| `node dist/src/main.js watchdog` | Checks the heartbeat. A stale one gets one restart per silent spell (see below) |
| `node dist/src/main.js watchdog --down` | Writes the crew-down record once the crew unit has failed for good, and sends it to Slack. It never kills |
| `node dist/src/main.js probe` | Reads the live services and prints one `OK` or `FAILED` line per check (see below). Only the owner runs it |
| `node dist/src/main.js slack-preview` | Sends one sample of every Slack message kind, from fixed sample data, to the `report` route only, each header marked `PREVIEW`. It reads only `SLACK_WEBHOOK_REPORT`, so the critical route never pages anyone |
| `node dist/src/main.js report --run <run id>` | Writes the Morning Report and the dashboard of that run again, from the run log only |
| `node dist/src/main.js dashboard` | Writes the crew dashboard `runs/index.html` from every run log under `runs/`, dry runs included |
| `node dist/src/main.js night-open` | Exits 0 only when a reboot should continue an interrupted night |
| `node dist/src/main.js run` | Checks the configuration and the host (see the preflight below), then starts the night with the real services |
| `node dist/src/main.js run --dry-run` | The same night in folders of its own, stopped before the first push. Nothing reaches the fork or Slack |

Create the file `state/STOP` to stop a running crew after its current step. Ctrl+C and closing the terminal do the same,
with a limit of 60 seconds for the step.

### Switches

| Control | What it stops | On and off | Restart? |
|---|---|---|---|
| `state/STOP` | The whole night, after the current step | `touch state/STOP`; delete it before the next start | No: read during the night. The crew exits, and starts again only when you start it |
| `state/HOLD_MERGES` | Merging only. Fixes, checks, reviews and pull requests go on. A job that reaches a merge ends held for a person, its pull request open | `touch state/HOLD_MERGES` for "merges held"; delete it for "merges allowed" | No: read again at each branch update and just before each merge, also after a restart that found a merge begun: a pull request already merged stays merged, one not merged is held |
| `state/HOLD_MERGES`, made by the crew | The crew creates the file itself when main's gate is red: after a merge, or in main's newest analysis at night start. It sends one critical Slack message after a merge | Fix main by pull request, then delete the file | No: it lasts across restarts until you delete it |
| `run --dry-run` | Everything after the first push | Start with the flag; start without it | Yes: it is chosen when the night starts |
| Autonomy table (`src/config/autonomy.ts`) | By kind of change: `pr-only` stops after the pull request opens, `skip` stops at the plan | Change the table by pull request | Yes: build and start again; a night keeps the table it started with |

The kind of a change comes from the path of its one file: `tests` (a `tests/` folder or `test_*.py`), `docs` (a `docs/`
folder, `*.md` or `*.rst`), `library` (any other `.py` file) and `other` (everything else). By default tests, docs and
library changes merge on their own and other changes are `pr-only`. A denied path is skipped whatever the table says.
A pr-only job uses a pull request from the night's limit and no merge. The crew never closes a held pull request.
The start line in the run log and the first Slack message of a new night say "merges allowed" or "merges held", and
list the table.

The rule table in the same file names rules and files a night leaves to a person. A row only makes a job's mode
stricter, the Planner reads it, and a denied path still wins:

| Rule or change | Mode | Why |
|---|---|---|
| `python:S6546`, and any rule whose fix needs Python 3.10 syntax | `skip` while `TARGET_MIN_PYTHON` is older than 3.10 | The fork supports Python 3.8. The constant follows the fork's `requires-python`; the crew reads no file for it |
| `python:S1192` in `arrow/locales.py` | `skip` | Sharing one string across unrelated languages is not a real fix |
| `python:S3776` (cognitive complexity) in a library file | `pr-only` | A person reviews the change |
| `python:S1135` (TODO note) and `python:S1134` (FIXME note) | `pr-only` | The note names work a person must decide on |
| `python:S5843` (complex regular expression) in a library file | `pr-only` | A regular expression change needs a person's review |
| `python:S125` (commented-out code) in a library file | `pr-only` | Removing commented-out code may remove documentation |
| Any library diff over 30 changed lines, as the guards count them | `pr-only` at the merge decision | The pull request opens, then the job is held for a person |

A job runs with the stricter of the mode the Planner saved and the mode the tables give it now, so a table changed
later never loosens a planned job, and a saved mode stricter than the table stays. A planned job whose mode is now
`skip` is skipped before any Fixer run, with the Planner's words. Only the diff size applies to every job, at the merge
decision.

| Exit code | Stop reasons |
|---|---|
| 0 | `window_closed`, `operator_stop`, `hangup` (SIGHUP: the terminal went away) |
| 2 | `preflight_failed`, or another crew is already running |
| 3 | `crash_loop`, or `circuit_open` of a night an older crew closed (the crew now cools down instead) |
| 4 | `fatal` |
| 5 | `stalled` |

## The real services

The crew talks only to the configured hosts: the SonarQube URL, `api.github.com`, `github.com` for git, and
`hooks.slack.com`. A redirect to another host is refused. Every request has a timeout and stops with the crew. A 5xx, a
timeout or an answer in an unexpected shape is "no answer", never a no and never a guess. `Retry-After` and GitHub's rate
limit headers make the crew wait. Tokens go only in an `Authorization` header, and answers are masked before they are
logged.

**Step order.** A job runs lease, worktree, begin_attempt, fix, fingerprint, verify, break, push, analyse, review,
decide, gate, open_pr, update, retest, merge_check and merge. `decide` goes back to begin_attempt for candidate 2, and
only while the night's Fixer runs allow it; otherwise the job parks as `fixer_runs_used`. Each attempt is pushed to its
own branch, `nightcrew/<job key>/attempt-<n>`, which the crew pushes once and never forces. The pull request uses the
branch of the attempt that passed, and merges with a merge commit. After the merge the crew reads main's head from
GitHub.

**Merge only the tested head.** `update` reads main's head. When main moved since the candidate was tested, it calls
GitHub's update of the pull request branch with `expected_head_sha` set to the tested head; GitHub merges main into the
branch. The crew never rebases and never force-pushes. `retest` fetches the new head, requires it to be exactly a merge
of main into the tested head, and runs the guards and the Verifier's checks on it in a fresh worktree. A failure parks
the job as `retest_failed`, and a conflict with main as `conflict`. `merge_check` waits for the gate on that exact
commit, then for the check runs: the checks to wait for are the (app, name) pairs of the check runs on main's head, read
from GitHub, so a run with the same name from another app never counts. Each must have a completed run on the tested
head that started at or after the pull request opened, or, after an update, at or after the committer date of the head
GitHub made. Both times are GitHub's, never the crew's clock. Every run on the tested head, expected or not, must end
with success, neutral or skipped. When all of that holds, the crew waits `checksSettleMs` (30 seconds, at most until
the deadline) and reads the list again; a run that appeared or changed meanwhile is waited for. GitHub creates a pull
request's own runs a few seconds after it opens, so an earlier push run of the same check never lets a merge through on
its own. All of this happens within `gateTimeoutMs`. A failed, cancelled or timed-out check, one that never appears,
has no run started after the pull request opened or the branch was updated, or never finishes, or a main head without
check runs parks the job as `checks_not_ok`, naming the check. `merge` sends `sha` set to the
tested head. When GitHub answers that the head moved, or that the branch is not up to date, nothing is merged and the
job goes back to `update`, at most three times. This works with "require branches to be up to date" on or off. Jobs
merge one at a time, so the next job sees the new main. The run log records `tested_sha`, `merged_sha`, `updated`, the
`checks` waited for as `app/name`, `checks_since` and `checks_wait_ms`, and the Morning Report says "updated to the latest main and retested" and
which candidate was used.

**Analysis runs on GitHub.** The SonarQube scanner is third-party code, so it never runs on this machine. The owner adds
a GitHub Actions workflow to the fork that analyses pushes to `master` and to `nightcrew/**`, and pull requests. It uses
secretless analysis through GitHub OIDC, so no analysis token is stored anywhere, not in Actions secrets either. The
`analyse` step only waits for the analysis of that commit on that branch. A reading counts only when the branch's newest
analysis is of exactly that commit. A gate that is OK is not enough: the fix must also leave no new SonarQube issue in
its file on that branch, or the attempt fails with one finding per new issue. `gateTimeoutMs` (15 minutes) now includes
the time the workflow waits in the queue and runs.

**GitHub token.** `NIGHTCREW_GITHUB_TOKEN` is a classic token with the `repo` scope only, because fine-grained tokens do
not work for an outside collaborator. `repo` reaches every repository the account can reach, so give the account write
access to the fork and nothing else. `git push` gets the token through a credential helper that reads
`NIGHTCREW_GIT_TOKEN` from the environment of that one git process, so it is never on a command line. The push runs
with `core.hooksPath=/dev/null`, so no hook of the target repository runs, never forces, and refuses a branch that holds
another commit.

Before each git command inside an attempt worktree, the crew checks that the worktree's `.git` is the file `git worktree
add` made: a regular file (no folder, no link) holding only a `gitdir:` line that names a folder in the clone's
`.git/worktrees`, whose own `gitdir` names this worktree back. Otherwise no git command runs there, the job is parked as
`worktree_tampered` (critical), and the worktree is kept for a person to look at.

**A refused credential.** A 401, or a 403 that is not a rate limit, from SonarQube, the GitHub API or git, is a
configuration error. Waiting cannot fix a wrong or revoked token, so it is never retried and never parks a job: the night
ends as `fatal`, with a critical Slack message.

**Slack.** Two routes are active: `critical` (`SLACK_WEBHOOK_CRITICAL`, with `@here`) and `report`
(`SLACK_WEBHOOK_REPORT`). The route table keeps errors, activity, cost and security for later; they are not required.

| Route | Messages |
|---|---|
| `critical` | A BLOCKER or CRITICAL issue over the limits or not fixed, a job of any severity parked for a critical reason (`conflict`, `git_failed`, `orphan_alive`, `permission_denied`, `review_changed_files`, `unexplained`, `worktree_tampered`) or quarantined, led by the reason, a broken invariant, a job that stopped moving (`job.stalled`, once per job and step), a stop for `crash_loop`, `circuit_open`, `fatal` or `preflight_failed` (with its problems, masked), safe mode (not built yet), crew down |
| `report` | The hourly summary, the report at every stop (the Morning Report when the window closed, else `Stop report: <reason>`), the probe message, the previews |

When the model cannot be reached, `critical` gets "The model is not reachable" once per outage, with the sign-in fix
and no Tirion text, and `report` gets "The model is reachable again" when a probe answers. The night-start message says
whether the model was reachable.

Every other critical line is counted in the hourly summary and is in the Morning Report. Messages are saved in the
SQLite outbox first and sent beside the crew, so a slow or failing Slack never stops or slows a job: the messages wait,
retry after 30 s, 1, 2, 5 and then 15 minutes, and go out on the next start. At most 10 go out in any minute, and a
message key is held back for 30 minutes. Messages use Block Kit without buttons and carry the run id. Text from the
services is masked and escaped, so it cannot mention or link anyone, and local paths become `[path]`.

Each message has three layers: a one-line fallback for phone notifications, a header with the status emoji and the
title, and a body in an attachment whose bar has the colour of its severity: red `#E01E5A` for critical, amber
`#ECB22E` for a warning (jobs parked, a limit used up, a failed probe check that is not about credentials), green
`#2EB67D` for ok, blue `#36C5F0` for information. The report message is built from the log's facts, never from the
Markdown file: an "At a glance" set of figures, then Critical items (one per cause), Done, Held for a person (one line
per reason with its pull request numbers, and "Merges held: N (switch on)" when the switch held any), Parked and why
(jobs that ended the same way for the same reason on one line), Night health, Tokens and value, and SonarQube before
and after. A held job is neither a failure nor a warning: when it is the most a night holds, the colour is blue.
Slack's limits are enforced: when a report is too long, whole lines are cut, the oldest Parked lines first, then
Tokens and value, then SonarQube; Critical items, Done and Night health are never cut, and the message says that the
full report is in `runs/`.

**Crew down.** The Watchdog runs when the crew cannot, so it saves crew down in the outbox and sends that one message to
`critical` itself, with a 5 second timeout and one retry. If that fails, the next crew start sends it, once.

**Probe.** `night-crew probe` reads, prints, and changes nothing. It fails loudly unless every check passes:

- the analysed commit and gate of main, the open issue count, and the head of the fork's main
- `x-oauth-scopes` is exactly `repo`, the login from `GET /user`, and that login's role on the fork is exactly `write`
- reading the fork's hooks and deploy keys is refused, so the token is not an admin's
- the fork holds no Actions secrets: any write collaborator can list and overwrite them, and the fork's workflow gets its
  SonarQube token through OIDC and reads none
- a `git push --dry-run` with the push's own helper and config, from a throwaway repository to an unused name, which
  needs push rights and sends nothing
- one `probe` message to the `report` route

## A real night

**Host paths.** The crew finds what it uses on the run host by these defaults. Each can be moved with an optional
setting in the env file, which must then be an absolute path. They are left out of `.env.example`.

| Path | Default | Setting |
|---|---|---|
| The crew's folder | `~/night-crew` | `NIGHTCREW_CREW_DIR` |
| The clone of the fork | `~/arrow` | `NIGHTCREW_ARROW_DIR` |
| Programs (`tirion`, `claude`, `uv`, `gitleaks`) | `~/.local/bin` | `NIGHTCREW_BIN_DIR` |
| Tirion | `~/.local/bin/tirion` | `NIGHTCREW_TIRION` |
| gitleaks | `~/.local/bin/gitleaks` | `NIGHTCREW_GITLEAKS` |
| The venvs `py310`, `py314` and `verify` | `~/venvs` | `NIGHTCREW_VENVS_DIR` |
| The optional voice venv `voice` | `~/venvs/voice` | `NIGHTCREW_VENVS_DIR` |
| The Kokoro model files (optional) | `~/venvs/voice-models` | `NIGHTCREW_VOICE_MODELS` |
| uv's Python builds | `~/.local/share/uv/python` | `NIGHTCREW_UV_PYTHON_DIR` |
| Tirion's settings | `~/.tirion` | `NIGHTCREW_TIRION_HOME` |

The venvs are made before the night from a lockfile with hashes. Nothing is installed during a night.

**Preflight.** Before any job, `run` checks the host. Each failure is printed as `<check>: <reason>`, the night stops
as `preflight_failed`, and the exit code is 2. Every check runs, so one start names every problem.

| Check | What must hold |
|---|---|
| `machine` | Linux, Node 22.18 or later, 512 MiB of free disk, 256 MiB of available memory |
| `limits` | The night window and every per-night limit are above 0 |
| `worktrees` | The worktree folder is not the home folder and does not hold it or the program folder |
| `programs` | `tirion`, git, gitleaks, `scripts/sandbox.sh` and `/usr/bin/bwrap` exist and may be run |
| `venvs` | Each venv has its python (and `verify` has ruff, Bandit and griffe), and each python links into uv's Python builds |
| `reboot` | No reboot is pending (`/var/run/reboot-required`) |
| `clock` | `timedatectl` says the clock is synced by NTP |
| `sandbox` | Each venv's python runs inside the sandbox. This is the smoke run of the real sandbox |
| `tirion` | `tirion providers show <profile> --json` says each provider profile the crew uses is configured |
| `github` | The head of the fork's main can be read |
| `clone` | The clone has no change of its own, its own config names `user.name` and `user.email`, and a fetch of main gives the head GitHub names |
| `sonarqube` | The gate of main can be read |

A Slack that cannot be reached only gives a warning on stderr: the outbox keeps every message until it can. The voice
is optional too: a missing voice venv or missing model files are no problem, and model files that do not match
`voice/SHA256SUMS` give one `voice:` warning, and the night's briefing is read by flite.
When the probe before the night says the model cannot be reached, the `tirion` check of the probe's provider profile is
only a warning too: a lost sign-in is an outage, not a broken host. The crew writes `preflight.warning`, begins the
outage with its one critical message and waits for the model as it does mid-night. A start that continues a night
that is open in the state (after a crash, a kill or a failed start) treats `github`, `clone` and `sonarqube` the same
way: a failure is a `preflight.warning` line ending in "the continued night starts all the same and waits for the
service", and the outage path waits with probes, so a restart during an outage does not use up systemd's start limit.
A refused credential is still a problem there, and a first start of a night keeps all three strict. Every other problem
still stops the start, and a failed start sends one critical message with its problems (once per set of problems, so a restart with
the same problems sends nothing new).
A kill switch present at the start is not a preflight problem: the crew stops as `operator_stop`, as at any other time.
`preflight.vortex` records whether Tirion's optional SonarQube add-on was ready; the crew does not use it ("off"), and
reads the quality gate itself.

**Tirion.** The Fixer is one headless Tirion session in the attempt worktree, with the brief on stdin. Its brief lets
it read files and run read-only commands inside the worktree and edit only the file of the issue; it runs no git,
Python, tests or installs, since the crew runs every check afterwards. The Reviewer is a
read-only one with the diff in its brief as data. It may read files and run read-only commands inside its worktree
only. A run that Tirion ends with a denied permission parks its job as `permission_denied`, which is critical, with no
retry that night. Each run writes its JSONL event stream, capped at 4 MiB and without the text and reasoning deltas,
to `state/tirion/<attempt>-<fix|review>-<run>.jsonl` (mode 600) beside its result file. The denied asks are read from
it: up to five lines of the tool and the first 80 characters of the command or path, masked, with paths outside the
worktree shown as `<outside>`, or "the asks were not recorded". They go to the park note and the attempt's findings.
Notes, the log, Slack and the Morning Report hold only text the crew built: the exit code and classification, Tirion's
counts and the recorded asks. The model's final text and the Reviewer's reasons go only to the attempt's findings,
which the next attempt reads as data. A diff over 64 KiB is not reviewed and parks the job as
`review_undecided`. The Reviewer's whole final answer must be one JSON object with its verdict and reasons, bare or in
one fenced block; anything else parks the job as `review_undecided`. A child gets only `PATH`, `HOME`, `LANG`, `TIRION_HOME` and its attempt id, never a token.

**The checks.** The Verifier runs them cheapest first, and the first failure ends the run: ruff, Bandit (no new
finding against the base commit), the public API of `arrow` (griffe), gitleaks, then pytest on Python 3.10 and 3.14.
Each runs in `scripts/sandbox.sh`: bubblewrap with no network, a read-only system, a blank home, and from the host only
the worktree, a temp folder at `/tmp` and the venv and uv folders read-only. The environment holds only `HOME`,
`PATH=/usr/bin:/bin`, `LANG`, `TMPDIR` and the values the crew passes, plus `PWD`, which bubblewrap sets to the
worktree. The script refuses a wrong call with exit 125 before anything starts, and so a path that, after its links are
resolved, is the home folder or holds it, holds `~/.config/night-crew`, or lies inside it. A refused check stops the
night as `fatal`.

**The Breaker.** It runs the base commit's `tests` folder twice on Python 3.10 in the same sandbox, once importing the
library from the base and once from the candidate's worktree, and measures which changed library lines the second run
executed. Each run first proves where it imported the library from. A test that passed on the base and fails on the
change is `broken`, which fails the attempt and names at most five test ids as the reason. Otherwise the verdict is
`held` when the tests ran a changed line, `not_covered` when they ran none or no library code changed, and `not_run`
when no verdict could be reached; these pass, and a pull request without `held` shows a warning row in its decision
card. The base's own run is kept for the night by base commit, so a later attempt on the same base runs pytest once.

**The decision card.** Each pull request is titled `fix(sonar): <rule> in <file>`, for example
`fix(sonar): python:S1192 in arrow/locales.py`, in at most 72 characters (a long path is shortened from the left with
`.../`). The Fixer's commit has the same subject, and its body says `Crew job key <key>.` as a plain sentence, never a
git trailer. The pull request body is a card built only from facts the crew recorded for the attempt: the issue, rule
and file on the first line, then a short summary in plain words. "What SonarQube found" gives the rule, the file and the
line, a link to the issue on SonarQube Cloud (from `NIGHTCREW_SONAR_PROJECT` and the issue key) and a link to the
rule's page on rules.sonarsource.com; "What changed" gives the files and the added and removed lines of the tested
diff, and points to the Files tab; "Who did what" names the Fixer (Tirion headless, its model and the candidate
number), the Reviewer (Tirion read-only, its model and verdict) and the SonarQube gate with its commit, and on a second
candidate why the first one failed, in the crew's own fixed words; "How it was checked" points to the table. A value
that fails its pattern is left out
of the summary, never printed raw. Then one table row per floor in the order the crew checked them (guards, each
check with its time, the behaviour proof, the SonarQube gate with the commit it was read on, the Reviewer's verdict
with its model and prompt version, the autonomy policy and the merge switch), a closing line on what the merge still
waits for or why it is held, and the attempt and job key under "Crew details". No model or service text goes into it:
SonarQube's message for the issue never appears. The verify and gate
facts are read from every run log file of the attempt, so a card built after a restart has them too; a fact that
cannot be found reads "not recorded", and building the card never stops the pull request from opening. The card is
never sent to Slack.

**Handoffs on each pull request.** After the pull request opens, the Supervisor adds a short comment with the
Reviewer's verdict ("Reviewer (Tirion, read-only) approved candidate 2 of 2", with the time in UTC), and after each gate
read on the tested head another one with "SonarQube quality gate on" the short sha, "passed" or "failed", and a link to
the pull request on SonarQube Cloud. On a second candidate it names the first one, its commit on the fork, why it failed
in the card's words, and that its findings went to Tirion. The Reviewer's reasons are model text: one is shown as "the
Reviewer's words" only when it is unchanged by the mask, at most 160 characters and plain (no link, mention or markup),
at most five, and the rest are counted as kept in the run log. Each comment carries a hidden marker with the attempt and
its kind, and is posted only when no comment on the pull request has it, so a restart never posts it twice or skips it.
A comment that fails is one `pr.comment` line with the result `skipped`, and changes nothing else.

**Dry run.** `run --dry-run` keeps its state, log and worktrees in `state/dry-run`, `runs/dry-run` and
`worktrees/dry-run`, and takes the real crew's lock, so the two never run together. It fixes, checks and reviews like a
real night. At the first push it writes `dry_run.stopped` and stops as `operator_stop` with the note "dry run: stopped
before the push". No intent is written, nothing is pushed, and nothing is sent to Slack. Started again, it goes on from
the same place.

## Run it under systemd

The units in `deploy/` are systemd user units of the dedicated `nightcrew` user. Nothing installs them for you.

Deploy a new build only between nights: a checkpoint saved by an older build parks as workflow_changed.

| Unit | What it does |
|---|---|
| `night-crew.service` | Runs one night, with restart rules, a memory ceiling and a lower CPU and disk share |
| `night-crew-watchdog.timer` | Runs the Watchdog every minute while the crew runs, and stops with it |
| `night-crew-watchdog.service` | One heartbeat check |
| `night-crew-down.service` | Runs once from `OnFailure=` when the crew unit has failed for good, and writes the crew-down record |
| `night-crew-boot.service` | At boot, starts the crew only when an interrupted night is waiting |

**Node.** The `nightcrew` user installs its own Node 22.18 at `~/.local/bin/node` and checks its checksum against the
`SHASUMS256.txt` of the release. The units run only that file, never the system Node. If it is missing, the crew unit
fails with `203/EXEC`, and the journal says so. There is no fallback.

**Install,** once, from the owner's account:

```sh
sudo loginctl enable-linger nightcrew      # its user manager runs from boot, without a login
sudo machinectl shell nightcrew@           # a shell of nightcrew with its user manager
```

Without `machinectl`, use `sudo -iu nightcrew` and then `export XDG_RUNTIME_DIR=/run/user/$(id -u)`, so that
`systemctl --user` reaches that user's manager.

Then, as `nightcrew`, with the crew checked out and built in `~/night-crew`:

```sh
ls -l ~/.local/bin/node && ~/.local/bin/node --version     # v22.18.0
install -d -m 700 ~/.config/night-crew
install -m 600 /dev/null ~/.config/night-crew/env           # then add the variables of .env.example
systemctl --user link ~/night-crew/deploy/night-crew.service ~/night-crew/deploy/night-crew-watchdog.timer \
  ~/night-crew/deploy/night-crew-watchdog.service ~/night-crew/deploy/night-crew-down.service \
  ~/night-crew/deploy/night-crew-boot.service
systemctl --user daemon-reload
systemctl --user enable night-crew-boot.service
```

If the crew lives elsewhere, `systemctl --user edit night-crew.service` sets another `WorkingDirectory=` (and the same
for the other services).

**Run and stop.** `systemctl --user start night-crew` starts a night. `touch ~/night-crew/state/STOP` stops it after the
current step, and so does `systemctl --user stop night-crew`, within 90 seconds. `journalctl --user -u 'night-crew*'`
shows the journal.

| How the crew ended | What systemd does |
|---|---|
| Exit 0: `window_closed`, `operator_stop`, `hangup` | Nothing. A person starts the next night |
| Exit 2: `preflight_failed`, or the lock is held | Restarts after 30 s, with a longer pause each time, up to 5 minutes |
| A crash or a kill (a signal) | Restarts the same way, and the crew resumes the night from SQLite |
| Exit 5: `stalled` | Restarts the same way, and the crew resumes the job from its last checkpoint. Three in a row without a new checkpoint are a crash loop |
| Exit 3: `crash_loop` (or an older crew's `circuit_open`). Exit 4: `fatal` | Never restarts. The crew wrote its own report |
| More than 20 starts in an hour, or no Node | The unit stays failed, and `night-crew-down.service` writes the crew-down record |

**New night or continued night.** A stop that needs a person finishes the night: `window_closed`, `operator_stop` (the
kill switch, `systemctl stop`, Ctrl+C, a shutdown), `crash_loop`, `fatal` and an older crew's `circuit_open`. The next
start then opens a new night with a full window. A start continues the open night, with the window it already had,
only when the last start ended without a clean stop (a kill, a power loss, an OOM kill), or with `hangup`, `stalled` or
`preflight_failed`. An open night whose window has passed is never continued: the next start closes it as
`window_closed`, writes a `night.closed` line, and opens a new night. The first log line (`crew.start`), the service
journal and the start message in Slack say which it is and when the window ends, in UTC and in the report's time zone.

**Reboot.** `night-crew-boot.service` runs `night-open`. It follows the same rule: it starts the crew only when the newest
night is unfinished, its window has not passed, and its last start crashed, was killed, hung up, stalled or failed its
preflight. After a finished night, or a stop that needs a person, a reboot starts nothing.

**Watchdog.** When the heartbeat is stale, the Watchdog kills the crew process once, but only when it can prove it is the
process that wrote the heartbeat (pid, start time and boot). `Restart=` brings the crew back. A beat after that ends the
silent spell. Still silent 10 minutes after its one restart, the crew is down: the Watchdog never kills again, and it
writes a critical line in the journal, an incident file in `runs/<date>/`, and, when the lock is free, a critical
`crew.down` line in the run log and a new Morning Report. `night-crew-down.service` writes the same record when the unit
has failed for good, unless the crew closed the night itself with `crash_loop`, `circuit_open` or `fatal`. Each spell
gets one record. The crash-loop guard still applies on top. The Watchdog also sends crew down to Slack itself (see
below).

**Limits.** `MemoryHigh=3G`, `MemoryMax=4G`, `MemorySwapMax=512M`, `TasksMax=1024`, `CPUWeight=20`, `IOWeight=20` and
`Nice=10`. A Fixer killed for memory fails its attempt, and the crew goes on (`OOMPolicy=continue`).

**Follow-up.** `ProtectSystem=strict` with `ReadWritePaths=`, and `PrivateTmp=`, need user namespaces, which Ubuntu
restricts for user units on this host. They need a system unit with `User=nightcrew`.

Check the units without installing them, as `nightcrew`: `systemd-analyze --user verify deploy/*.service deploy/*.timer`.
It names a missing `~/.local/bin/node` or `~/night-crew`.

## Run it every night

`deploy/night-crew.timer` starts `night-crew.service` every day at 19:00 UTC (`OnCalendar=*-*-* 19:00:00 UTC`). It has
`Persistent=false`, so a start missed while the machine was off is never run late: the crew waits for the next evening.
No script enables it. To use it, as `nightcrew`, after the install above:

```sh
systemctl --user link ~/night-crew/deploy/night-crew.timer
systemctl --user daemon-reload
systemctl --user enable --now night-crew.timer
```

See the next start with `systemctl --user list-timers night-crew.timer`. To change the time, `systemctl --user edit
night-crew.timer` sets another `OnCalendar=`.

The switches still win. A night the timer starts while `state/STOP` is present stops at once, and
`systemctl --user disable --now night-crew.timer` ends the schedule; the next start is then by hand again.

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

## SonarQube on the target project

The target is the fork of the Python library that the crew works on. Set it up like this:

- **Quality profile:** Sonar's built-in Python profile "Sonar way comprehensive"
- **Quality gate:** unchanged. The crew reads the gate and never edits it
- **Analysis:** in the fork's GitHub Actions workflow, with secretless analysis through GitHub OIDC. No analysis token is
  stored anywhere, not in Actions secrets either
- **Token:** the crew's `NIGHTCREW_SONAR_TOKEN` only reads issues, analyses and the gate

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
