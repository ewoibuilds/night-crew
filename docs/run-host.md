# A real night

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
