# Ewoibuilds Night Crew: Morning Report

Critical first: A job was stopped: conflict for python:S6546 in arrow/api.py at 09:12 EAT (and 18 more critical items); the crew also fixed 15 SonarQube issues and merged 15 pull requests, 1 job was parked, and 3 things need you.

Run 2026-12-22T04-35-08Z-6ab8a2, started at 07:35 EAT.

## 1. Needs you

- Critical: A job was stopped: conflict: python:S6546 in arrow/api.py, parked because the branch conflicts with main
- Critical: A CRITICAL issue is over the limits: 18 jobs in 2 files (arrow/arrow.py, arrow/parser.py), rules python:S3776, skipped: risk 4 is over the limit of 3
- Held for a person, by policy, library changes are pr-only: pull request 54 ([pull request 54](https://github.com/ewoibuilds/arrow/pull/54))

## 2. What went wrong

- python:S6546 in arrow/api.py parked because the branch conflicts with main
- Candidate 1 for a TODO left in the code in arrow/api.py failed: the fix leaves a new SonarQube issue in arrow/api.py.
- A limit ended work early: all 15 merges at 15:07 EAT.

## 3. Done

- An old-style typing.Union hint: python:S6546 in arrow/arrow.py, merged in pull request 42 at 07:42 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 42](https://github.com/ewoibuilds/arrow/pull/42), [commit 24401eb](https://github.com/ewoibuilds/arrow/commit/24401ebf9d29ecbfc7816ce9053bcda743f5fc1d), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEKJ1DnRdTVV3LH))
- An old-style typing.Union hint: python:S6546 in arrow/parser.py, merged in pull request 43 at 08:13 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 43](https://github.com/ewoibuilds/arrow/pull/43), [commit 0d24955](https://github.com/ewoibuilds/arrow/commit/0d249555b018df13797360048e548ad64bd593db), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEmJ1DnRdTVV3Lg))
- An old-style typing.Union hint: python:S6546 in arrow/factory.py, merged in pull request 44 at 08:45 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 44](https://github.com/ewoibuilds/arrow/pull/44), [commit eb8b303](https://github.com/ewoibuilds/arrow/commit/eb8b303de9e1e7efa2417b6af9443f8b97b1075e), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMD3J1DnRdTVV3K-))
- An old-style typing.Union hint: python:S6546 in arrow/locales.py, merged in pull request 45 at 09:18 EAT; behaviour check: held; candidate 1 of 2 ([pull request 45](https://github.com/ewoibuilds/arrow/pull/45), [commit 82c8a37](https://github.com/ewoibuilds/arrow/commit/82c8a370e4dac755b9523c4e9492c60cb8c66744), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMBOJ1DnRdTVV3K0))
- An old-style typing.Union hint: python:S6546 in arrow/arrow.py, merged in pull request 46 at 09:49 EAT; behaviour check: held; candidate 1 of 2 ([pull request 46](https://github.com/ewoibuilds/arrow/pull/46), [commit c9f0aa1](https://github.com/ewoibuilds/arrow/commit/c9f0aa1f216cf94cea000ad430ad600865daf304), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEKJ1DnRdTVV3LI))
- An old-style typing.Union hint: python:S6546 in arrow/parser.py, merged in pull request 47 at 10:21 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 47](https://github.com/ewoibuilds/arrow/pull/47), [commit 9091550](https://github.com/ewoibuilds/arrow/commit/9091550eb9591c53233b16d37fbfc3d32f98ba15), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEmJ1DnRdTVV3Lh))
- An old-style typing.Union hint: python:S6546 in arrow/locales.py, merged in pull request 48 at 10:53 EAT; behaviour check: held; candidate 1 of 2 ([pull request 48](https://github.com/ewoibuilds/arrow/pull/48), [commit cc4ac60](https://github.com/ewoibuilds/arrow/commit/cc4ac603bf13cda7bddee8d6e1b2d2efcdbf2330), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMBOJ1DnRdTVV3K1))
- An old-style typing.Union hint: python:S6546 in arrow/factory.py, merged in pull request 49 at 11:25 EAT; behaviour check: held; candidate 1 of 2 ([pull request 49](https://github.com/ewoibuilds/arrow/pull/49), [commit be82823](https://github.com/ewoibuilds/arrow/commit/be828238575a3742a9cd01eca3aa96c5fcda363e), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMD3J1DnRdTVV3K9))
- An old-style typing.Union hint: python:S6546 in arrow/api.py, merged in pull request 50 at 11:57 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 50](https://github.com/ewoibuilds/arrow/pull/50), [commit 1121d78](https://github.com/ewoibuilds/arrow/commit/1121d782560be1c5d888554b64e50aa59b2da60e), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFME7J1DnRdTVV3Lu))
- An old-style typing.Union hint: python:S6546 in arrow/arrow.py, merged in pull request 51 at 12:30 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 51](https://github.com/ewoibuilds/arrow/pull/51), [commit aff099b](https://github.com/ewoibuilds/arrow/commit/aff099b87364277c5ea39bf217505c4b89527832), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEKJ1DnRdTVV3LJ))
- An old-style typing.Union hint: python:S6546 in arrow/locales.py, merged in pull request 52 at 13:01 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 52](https://github.com/ewoibuilds/arrow/pull/52), [commit 13b4ac7](https://github.com/ewoibuilds/arrow/commit/13b4ac7bbc7c502b652f1981500d12dd1df5fe7c), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMBOJ1DnRdTVV3K2))
- An old-style typing.Union hint: python:S6546 in arrow/parser.py, merged in pull request 53 at 13:34 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 53](https://github.com/ewoibuilds/arrow/pull/53), [commit d9936eb](https://github.com/ewoibuilds/arrow/commit/d9936ebc510f7ae8c2eba16c09fe8934c9dec35e), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEmJ1DnRdTVV3Lj))
- An old-style typing.Union hint: python:S6546 in arrow/arrow.py, merged in pull request 55 at 14:11 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 55](https://github.com/ewoibuilds/arrow/pull/55), [commit 3ab1e58](https://github.com/ewoibuilds/arrow/commit/3ab1e584347b0c50a97a14aedf9c40ec0949403d), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEKJ1DnRdTVV3LK))
- An old-style typing.Union hint: python:S6546 in arrow/parser.py, merged in pull request 56 at 14:37 EAT; behaviour check: not covered; candidate 1 of 2 ([pull request 56](https://github.com/ewoibuilds/arrow/pull/56), [commit cffb4ef](https://github.com/ewoibuilds/arrow/commit/cffb4ef36ce66dfed34f16cfc55580e8a5ff52f1), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMEmJ1DnRdTVV3Lk))
- An old-style typing.Union hint: python:S6546 in arrow/locales.py, merged in pull request 57 at 15:09 EAT; behaviour check: held; candidate 1 of 2 ([pull request 57](https://github.com/ewoibuilds/arrow/pull/57), [commit 74b10a8](https://github.com/ewoibuilds/arrow/commit/74b10a8cc6cbbf65e68c50340e56e6c741ed540c), [issue](https://sonarcloud.io/project/issues?id=ewoibuilds_arrow&open=AaKBFMBOJ1DnRdTVV3K3))

## 4. What went well

- 15 fixes merged in 15 pull requests.
- 15 SonarQube issues fewer: 134 open before, 119 after.
- Main's SonarQube gate read green after every merge (15 of 15).

- Left alone on purpose: 126 critical issues skipped by our rule table (python:S1192 in arrow/locales.py).
- Left alone on purpose: 18 jobs skipped by policy or over the limits, in 2 files (arrow/arrow.py, arrow/parser.py), rules python:S3776.
- Left alone on purpose: 13 jobs superseded by newer work on the same issue, in 4 files (arrow/locales.py, arrow/arrow.py, arrow/parser.py and 1 more), rules python:S6546.

## 5. Sign-offs

- Scout: read 134 open issues, picked 18.
- Planner (Omega, model-ranked): ranked 18 jobs; first python:S6546 in arrow/arrow.py because the model gave another reason.
- Fixer (Tirion): 18 attempts, 16 candidates passed every check.
- Reviewer (Tirion, read-only): reviewed 16 candidates, refused none.
- Breaker: ran the base's tests against the change for 18 candidates.
- Verifier: read the SonarQube gate on 16 exact commits.
- Supervisor: merged 15 pull requests, held 1 for a person.
- Watchdog: nothing to report, which is the point.

## 6. Night health

No interruptions.

Rounds: 4.
Behaviour check: 5 held, 0 broken, 12 not covered, 0 not run.
Time: worked 1 h 48 min, waited for pacing or a used-up limit 6 h 12 min, waited for SonarQube or GitHub to answer the scout or plan 0 s, idle 0 s, down 0 s.
Limits used up: all 15 merges at 15:07 EAT.
Last stop: window\_closed at 15:35 EAT.

## 7. Tokens and value

- Verdict: Worth it: 15 fixes merged, and 4% of the tokens went to jobs that did not merge, not counting jobs held for a person (at most 50%).
- Planner: 60641 tokens in 4 runs, estimated $0.17 at API prices
- Fixer: 1609537 tokens in 18 runs, estimated $2.36 at API prices
- Reviewer: 848429 tokens in 16 runs, estimated $0.92 at API prices
- Total: 2518607 tokens in 38 runs, estimated $3.45 at API prices
- Limits used: jobs 17 of 36, Fixer runs 18 of 72, pull requests 16 of 25, merges 15 of 15
- Tokens per job outcome: merged 2141398 (15 jobs), held 215712 (1 job), parked 100856 (1 job), superseded 0 (0 jobs), quarantined 0 (0 jobs), still open 0 (0 jobs)
- Tokens per merged fix: 167907 (2518607 tokens over 15 merged fixes)
- SonarQube issues removed per 100,000 tokens: 0.6, from 134 open issues in round 1 to 119 in the reading after the window closed
- Tokens on jobs that did not merge: 4%, not counting jobs held for a person
- Costliest park reasons: conflict 100856 tokens (1 job)
- Runs without a token count: none

## 8. SonarQube before and after

- Before: 134 open issues
- After: 119 open issues

## 9. Follow-ups

- 1 pull request waits for a decision by a person
- a limit ended work early (all 15 merges at 15:07 EAT): worth checking that it fits the backlog

The dashboard of this night is `runs/2026-12-22/morning-report-2026-12-22T04-35-08Z-6ab8a2.html`. Check the log chain with `node dist/src/main.js verify-log`.
