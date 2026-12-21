# Commands, switches and rules

You need Linux and Node 22.18 or later; the [README](../README.md#setup) has the first three commands. Secrets come
only from environment variables, and `.env.example` lists every name.

## Commands

| Command | What it does |
|---|---|
| `node dist/src/main.js doctor` | Checks Node, the lock, free disk and available memory (`MemAvailable` in `/proc/meminfo`), and names missing variables |
| `node dist/src/main.js verify-log` | Checks the hash chain of the run log in `runs/` and each file against its pin in `runs/manifest.json`. The crew pins every file when it closes the log, the newest included. After a crash, or while a crew runs, it says that the newest file is not pinned. That is a note, not a broken chain |
| `node dist/src/main.js watchdog` | Checks the heartbeat. A stale one gets one restart per silent spell (see [Watchdog](systemd.md)) |
| `node dist/src/main.js watchdog --down` | Writes the crew-down record once the crew unit has failed for good, and sends it to Slack. It never kills |
| `node dist/src/main.js probe` | Reads the live services and prints one `OK` or `FAILED` line per check (see [Probe](real-services.md)). Only the owner runs it |
| `node dist/src/main.js slack-preview` | Sends one sample of every Slack message kind, from fixed sample data, to the `report` route only, each header marked `PREVIEW`. It reads only `SLACK_WEBHOOK_REPORT`, so the critical route never pages anyone |
| `node dist/src/main.js report --run <run id>` | Writes the Morning Report and the dashboard of that run again, from the run log only |
| `node dist/src/main.js dashboard` | Writes the crew dashboard `runs/index.html` from every run log under `runs/`, dry runs included |
| `node dist/src/main.js night-open` | Exits 0 only when a reboot should continue an interrupted night |
| `node dist/src/main.js run` | Checks the configuration and the host (see the [preflight](run-host.md)), then starts the night with the real services |
| `node dist/src/main.js run --dry-run` | The same night in folders of its own, stopped before the first push. Nothing reaches the fork or Slack |

Create the file `state/STOP` to stop a running crew after its current step. Ctrl+C and closing the terminal do the same,
with a limit of 60 seconds for the step.

## Switches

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
| `python:S6546`, and any rule whose fix needs Python 3.10 syntax | `skip` while `TARGET_MIN_PYTHON` is older than 3.10 | The fork requires Python 3.10, so the rule is not skipped now; it is skipped whenever `TARGET_MIN_PYTHON` is older than 3.10. The constant follows the fork's `requires-python`; the crew reads no file for it |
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


## SonarQube on the target project

The target is the fork of the Python library that the crew works on. Set it up like this:

- **Quality profile:** Sonar's built-in Python profile "Sonar way comprehensive"
- **Quality gate:** unchanged. The crew reads the gate and never edits it
- **Analysis:** in the fork's GitHub Actions workflow, with secretless analysis through GitHub OIDC. No analysis token is
  stored anywhere, not in Actions secrets either
- **Token:** the crew's `NIGHTCREW_SONAR_TOKEN` only reads issues, analyses and the gate
