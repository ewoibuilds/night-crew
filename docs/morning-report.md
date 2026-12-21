# The Morning Report

No night is committed in `runs/` yet. The Morning Report, the night page and the crew dashboard described here are
published there from the next night on.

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
From the next night on, the night page's band also shows a short title of at most 10 words in display size, with the
full opening sentence under it.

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
there is one. From the next night on, a held item with two or more pull requests is one card that lists each of them,
and a critical card is titled with its line up to the first colon. A night with nothing to decide shows one card:
"Nothing needs you. Go get coffee." Below it come the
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

## The morning briefing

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
