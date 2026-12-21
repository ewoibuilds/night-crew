# The real services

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
