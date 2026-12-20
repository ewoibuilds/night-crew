import { CREW_NAME } from "../report/crew-name.js";
import type { ReportFacts } from "../report/morning-report.js";
import { EMPTY_CHARTS } from "../report/night-charts.js";
import type { Mask } from "../runlog/mask.js";
import type { Clock } from "../util/clock.js";
import { buildBlocks, type SlackContent } from "./blocks.js";
import { AUTONOMY } from "../config/autonomy.js";
import { MAIN_UNREAD_FIX } from "../process/hold-merges.js";
import {
  criticalContent,
  criticalGroupContent,
  GROUP_TITLES,
  mergesReleasedContent,
  modelReachableContent,
  modelUnavailableContent,
  serviceBackContent,
  serviceOutageContent,
  nightStartContent,
  probeContent,
  reportContent,
  summaryContent,
} from "./messages.js";
import type { MessageKind } from "./routes.js";
import { SlackWebhook } from "./slack.js";

/** Slack takes about one message a second on a webhook. */
export const PREVIEW_GAP_MS = 1_100;

/** A sample fork: the preview's links point at GitHub's own placeholder repository, never at a real fork. */
const SAMPLE_PULLS = "https://github.com/octocat/Hello-World/pull";

const SAMPLE_REPORT: ReportFacts = {
  runId: "preview",
  fixed: 3,
  held: 1,
  parked: 1,
  critical: 1,
  headline:
    "Critical first: A job was stopped: review_changed_files for python:S5754 in library/core.py at 02:10 EAT; the crew also fixed 3 SonarQube issues and merged 3 pull requests, 1 job was parked, and 2 things need you.",
  tone: "critical",
  needsYou: { empty: false, items: [] },
  wentWrong: { empty: false, items: [] },
  wentWell: { empty: false, items: [] },
  alsoHappened: [],
  changes: [],
  signOffs: [],
  crew: {},
  followUps: { empty: false, items: [] },
  timeline: [],
  cost: "$1.20 at API prices",
  costPerFix: "$0.40 at API prices",
  charts: EMPTY_CHARTS,
  spend: { tokens: 120_000, runs: 8, runsWithoutTokens: 0, usdMicros: 1_200_000, runsWithUsd: 8, merged: 3 },
  glance: [
    { label: "SonarQube open before", value: "42" },
    { label: "SonarQube open after", value: "39" },
    { label: "Fixes merged", value: "3" },
    { label: "Pull requests merged", value: "3" },
    { label: "Held for a person", value: "1" },
    { label: "Jobs parked", value: "1" },
    { label: "Critical items", value: "1" },
    { label: "Run time", value: "6 h 05 min" },
    { label: "Cost", value: "$1.20 at API prices" },
  ],
  sections: [
    {
      id: "needs",
      title: "Needs you",
      lines: [
        "• Critical: 02:10 EAT python:S5754 in library/core.py job.state PARKED(review_rejected): the Reviewer asked for changes",
        { text: "• Held for a person, by policy, other changes are pr-only: pull request 15", links: [{ label: "pull request 15", url: `${SAMPLE_PULLS}/15` }] },
      ],
    },
    {
      id: "wrong",
      title: "What went wrong",
      lines: [
        "• Parked: PARKED(review_rejected) python:S5754 in library/core.py: the Reviewer asked for changes",
        "• Candidate 1 for python:S1192 in library/io.py failed because the pytest-3.14 check failed.",
        "• The model was unreachable for 20 min, from 01:10 to 01:30 (UTC).",
        "• 03:12 the process stopped. 03:13 picked up again from step 4 of 6.",
      ],
    },
    {
      id: "done",
      title: "Done",
      lines: [
        { text: "• An unused local variable: python:S1481 in library/util.py, merged in pull request 12 at 00:40 EAT; behaviour check: held", links: [{ label: "pull request 12", url: `${SAMPLE_PULLS}/12` }] },
        {
          text: "• The same text written out several times: python:S1192 in library/io.py, merged in pull request 13 at 01:15 EAT; behaviour check: held; candidate 2 of 2",
          links: [{ label: "pull request 13", url: `${SAMPLE_PULLS}/13` }],
        },
        { text: "• A function too complex to follow: python:S3776 in library/parse.py, merged in pull request 14 at 03:05 EAT; behaviour check: held", links: [{ label: "pull request 14", url: `${SAMPLE_PULLS}/14` }] },
        "Behaviour check: 3 held, 0 broken, 0 not covered, 0 not run.",
      ],
    },
    { id: "well", title: "What went well", lines: ["• 3 fixes merged in 3 pull requests.", "• 3 SonarQube issues fewer: 42 open before, 39 after."] },
    { id: "health", title: "Night health", lines: ["• stopped at 06:12 EAT, picked up at 06:13 EAT from step 4 of 6 (review)", "Rounds: 4.", "Limits used up: none.", "Last stop: window_closed at 06:00 EAT."] },
    { id: "tokens", title: "Tokens and value", lines: ["• Verdict: Worth it: 3 fixes merged, and 12% of the tokens went to jobs that did not merge (at most 40%).", "• Total: 310000 tokens in 8 runs, estimated $1.20 at API prices"] },
    { id: "sonar", title: "SonarQube before and after", lines: ["• Before: 42 open issues", "• After: 39 open issues"] },
    { id: "follow", title: "Follow-ups", lines: ["• the model was unreachable for 20 min: check the sign-in", "• 1 pull request waits for a decision by a person"] },
  ],
};

const ABOUT = "CRITICAL python:S5754 in library/core.py";

/** Critical issues over the limits that came due in one pass: the grouped form, with more than fit. */
const OVER_LIMITS = Array.from({ length: 12 }, (_, index) => `${index % 3 === 0 ? "BLOCKER" : "CRITICAL"} python:S5754 in library/module_${index + 1}.py`);

/** One fixed sample of every kind. The record type makes a new kind need a sample. */
const SAMPLES: Readonly<Record<MessageKind, SlackContent>> = {
  critical_over_limits: criticalGroupContent(GROUP_TITLES.critical_over_limits(OVER_LIMITS.length), OVER_LIMITS),
  critical_not_fixed: criticalContent("A CRITICAL issue was not fixed.", ABOUT, [`${ABOUT} was not fixed (PARKED(review_rejected))`, "the Reviewer asked for changes"], [
    "A sample of a prepared fix: re-run the job after the Reviewer's change is made.",
  ]),
  invariant_broken: criticalContent("An invariant is broken.", "a merged job has no pull request", ["a merged job has no pull request"]),
  crew_stop: { ...criticalContent("The crew stopped: fatal.", "GitHub refused NIGHTCREW_GITHUB_TOKEN", ["GitHub refused NIGHTCREW_GITHUB_TOKEN (401 on POST /git-receive-pack)"]), title: `${CREW_NAME} stopped: fatal` },
  safe_mode: criticalContent("Night Crew is in safe mode.", "the run log failed its check", ["the run log failed its check"]),
  crew_down: criticalContent("Night Crew is down and needs a person.", "no heartbeat since 02:14 UTC", ["no heartbeat since 02:14 UTC"]),
  main_gate_red: criticalContent("Main's quality gate is red after a merge, so the crew turned merges off.", "pull request 12 merged as 1a2b3c4", [
    "pull request 12 merged as 1a2b3c4",
    "main's gate: ERROR",
    "SonarQube: new_coverage is 61.0 (ERROR, the limit is LT 80)",
  ], ["look at the failing conditions on main, fix them by pull request, then delete state/HOLD_MERGES"]),
  main_gate_unread: criticalContent("Main's gate could not be read after pull request 12 (no analysis in time), so the crew held merges.", "pull request 12 merged as 1a2b3c4", [
    "pull request 12 merged as 1a2b3c4",
    "main's gate could not be read after pull request 12 (no analysis in time)",
  ], [MAIN_UNREAD_FIX]),
  model_unavailable: modelUnavailableContent("2026-12-19T01:10:00.000Z", 10),
  job_stalled: criticalContent("A job stopped moving.", "python:S1481 in library/module_1.py at review", ["no change for 41 min at review"]),
  model_reachable: modelReachableContent("2026-12-19T01:10:00.000Z", "2026-12-19T01:40:00.000Z", 30),
  service_outage: serviceOutageContent("SonarQube", "2026-12-19T01:10:00.000Z"),
  service_back: serviceBackContent("SonarQube", "2026-12-19T01:10:00.000Z", "2026-12-19T01:16:00.000Z", 6, 2),
  merges_released: mergesReleasedContent("OK at 1a2b3c4, complete, for main's current head"),
  night_start: nightStartContent(false, AUTONOMY, { gate: "OK", sha: "1a2b3c4", heldByCrew: false }, true),
  summary: summaryContent({ round: 3, jobs: { MERGED: 2, PARKED: 1, PLANNED: 4 }, pullRequests: 3, merges: 2, usedUp: [], criticalLines: 0, backlog: 0, heldBack: 0, mergesHeld: 0 }),
  morning_report: reportContent(SAMPLE_REPORT, "window_closed", "2026-12-18/morning-report-preview.md"),
  probe: probeContent([
    { name: "SonarQube", ok: true, text: "main was analysed at 1a2b3c4, and its gate is OK", credential: false },
    { name: "Admin reads", ok: false, text: "admin reads are allowed: /repos/owner/fork/hooks answered 200", credential: true },
    { name: "Slack", ok: true, text: "this message reached the report route", credential: false },
  ]),
};

export interface PreviewOptions {
  /** The report webhook. The preview never sends to the critical route, so no phone is paged. */
  readonly webhook: string;
  readonly mask: Mask;
  readonly clock: Pick<Clock, "now" | "sleep">;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  /** Tests only: a webhook on 127.0.0.1 over plain HTTP. */
  readonly allowPlainHttp?: boolean;
}

/** Sends one sample of every kind to the report route, marked PREVIEW and without `<!here>`. Exits 0 only when all went out. */
export async function slackPreview(options: PreviewOptions): Promise<{ readonly lines: readonly string[]; readonly exitCode: number }> {
  const { mask, clock, signal } = options;
  const webhook = new SlackWebhook("report", options.webhook, {
    mask,
    clock,
    signal,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.allowPlainHttp === true ? { allowPlainHttp: true } : {}),
  });
  const lines: string[] = [];
  const kinds = Object.keys(SAMPLES) as MessageKind[];
  for (const [index, kind] of kinds.entries()) {
    if (index > 0) await clock.sleep(PREVIEW_GAP_MS);
    const body = buildBlocks({ kind, content: SAMPLES[kind], runId: "preview", time: clock.now().toISOString() }, mask, { preview: true });
    const sent = await webhook.send(body);
    lines.push(sent.ok ? `OK     ${kind}` : `FAILED ${kind}: ${sent.error}`);
  }
  const failed = lines.filter((line) => line.startsWith("FAILED")).length;
  lines.push(failed === 0 ? `All ${kinds.length} previews were sent to the report route.` : `FAILED: ${failed} of ${kinds.length} previews were not sent.`);
  return { lines, exitCode: failed === 0 ? 0 : 1 };
}
