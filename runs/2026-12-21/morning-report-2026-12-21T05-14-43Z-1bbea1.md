# Ewoibuilds Night Crew: Morning Report

Critical first: A CRITICAL issue is over the limits for python:S3776 in arrow/parser.py at 08:15 EAT (4 jobs) (and 3 more critical items); the crew also merged 0 fixes, and the after count was not read, no job was parked, and 1 thing needs you.

Run 2026-12-21T05-14-43Z-1bbea1, started at 08:14 EAT.

## 1. Needs you

- Critical: A CRITICAL issue is over the limits: 4 jobs in 2 files (arrow/parser.py, arrow/formatter.py), rules python:S3776, S5720, skipped: risk 4 is over the limit of 3

## 2. What went wrong

- The night ended early: operator\_stop at 08:20 EAT.
- Candidate 1 for a regular expression too complicated to read in arrow/formatter.py failed: the crew was interrupted.
- 08:15 the process crashed. 08:16 picked up again from step 4 of 17.

## 3. Done

Nothing was merged.

## 4. What went well

Nothing the log shows went well enough to list.

- Left alone on purpose: 42 critical issues skipped by our rule table (python:S1192 in arrow/locales.py).
- Left alone on purpose: 50 jobs skipped by policy or over the limits, in 3 files (arrow/locales.py, arrow/parser.py, arrow/formatter.py), rules python:S6546, S3776, S5720.

## 5. Sign-offs

- Scout: read 134 open issues, picked 1.
- Planner (Omega, model-ranked): ranked 1 job; first python:S5843 in arrow/formatter.py because no recent job touched its file.
- Fixer (Tirion): 1 attempt, 0 candidates passed every check.
- Breaker: ran the base's tests against the change for 1 candidate.

## 6. Night health

- crashed at 08:15 EAT, picked up at 08:16 EAT from step 4 of 17 (fix) in round 1

Rounds: 1.
Behaviour check: 0 held, 0 broken, 1 not covered, 0 not run.
Time: worked 5 min, waited for pacing or a used-up limit 0 s, waited for SonarQube or GitHub to answer the scout or plan 0 s, idle 0 s, down 2 min.
Limits used up: none.
Last stop: operator\_stop at 08:20 EAT.

## 7. Tokens and value

- Verdict: Not worth it yet: no fix merged.
- Planner: 12978 tokens in 1 run, estimated $0.04 at API prices
- Fixer: 125089 tokens in 1 run, estimated $0.33 at API prices
- Reviewer: 0 tokens in 0 runs
- Total: 138067 tokens in 2 runs, estimated $0.37 at API prices
- Limits used: jobs 1 of 36, Fixer runs 1 of 72, pull requests 0 of 25, merges 0 of 15
- Tokens per job outcome: merged 0 (0 jobs), held 0 (0 jobs), parked 0 (0 jobs), superseded 0 (0 jobs), quarantined 0 (0 jobs), still open 125089 (1 job)
- Tokens per merged fix: no fix merged
- SonarQube issues removed per 100,000 tokens: 0.0, from 134 open issues in round 1 to 134 in the count of round 1, as there is no reading after the night
- Tokens on jobs that did not merge: 91%
- Costliest park reasons: none
- Runs without a token count: none

## 8. SonarQube before and after

- Before: 134 open issues
- After: not read

## 9. Follow-ups

- the process crashed once: the incident files in runs/ say why

The dashboard of this night is `runs/2026-12-21/morning-report-2026-12-21T05-14-43Z-1bbea1.html`. Check the log chain with `node dist/src/main.js verify-log`.
