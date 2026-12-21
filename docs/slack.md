# What the crew sends to Slack

The crew sends its messages to two Slack channels: `critical`, which mentions `@here`, and `report`. Every message holds
only text the crew built, carries the run id, and is saved in the crew's outbox before it is sent, so a slow Slack never
slows a job. [The real services](real-services.md) lists every kind of message and its channel.

The screenshots below are real messages. Slack shows each message at the reader's local time (EAT here); the small line
under each one gives the run id and the time in UTC.

## Hourly summary

At each new hour of the crew's clock, the crew sends one summary to `report`: the round, the jobs by state, the pull
requests and merges of the night so far, the limits used up, the critical lines of the hour and the Slack backlog. Its
colour is red when the hour had a critical line, amber when jobs were parked or a limit was used up, blue when jobs are
held for a person, and green otherwise.

![Two Night Crew hourly summaries in Slack from run 642e9f, at 22:00 and 23:00 UTC on 20 Dec 2026, each with a green
bar and a check mark: rounds 13 and 15, no jobs, 0 pull requests, 0 merges, no limits used up, 0 critical lines this
hour and an empty Slack backlog.](images/slack-hourly.png)

Two hourly summaries from run 642e9f, the night in which the Scout found no job the rules allowed.

## Critical messages

A critical message goes to `critical` as soon as the crew records it, without waiting for the hourly summary: for
example a BLOCKER or CRITICAL issue that is over the limits or could not be fixed, a job parked for a critical reason,
a broken invariant, a job that stopped moving, or a stop such as `fatal` or `circuit_open`.

![Three critical Night Crew messages in Slack from run c91f09 on 20 Dec 2026, each with @here and a red bar. At 14:27
UTC: a CRITICAL python:S3776 issue in arrow/arrow.py could not be fixed, all 2 attempts failed. At 14:27 UTC: 6
critical issues are over the limits, all python:S3776 in arrow/arrow.py and arrow/parser.py. At 14:34 UTC: 3 more
critical python:S3776 issues in arrow/parser.py are over the limits.](images/slack-critical.png)

Critical messages from run c91f09, sent while the night was running.

## Morning Report

When the night window closes, the crew sends the Morning Report to `report`; any other stop sends a stop report that
names the reason. The message opens with "At a glance" figures and puts Needs you first, then the sections of the
[Morning Report](morning-report.md), cut to fit Slack's limits, and it names the night page file.

![The Night Crew Morning Report in Slack for run 642e9f, with a green bar. At a glance: SonarQube open issues 142
before and 142 after, 0 fixes merged, 0 pull requests merged, 0 held for a person, 0 jobs parked, 0 critical items,
run time 8 h 00 min, cost not recorded. Needs you: Nothing needs you. Go get coffee.](images/slack-morning-report.png)

The morning summary of run 642e9f, sent when its window closed at 23:50 UTC on 20 Dec.
