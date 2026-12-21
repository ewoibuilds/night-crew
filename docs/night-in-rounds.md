# A night in rounds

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
