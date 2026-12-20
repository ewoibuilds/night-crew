import { NO_REASON } from "../agents/reviewer.js";
import { gateComment, reviewComment, type EarlierCandidate, type HandoffKind } from "../domain/handoff.js";
import { linkSettingsOf } from "../domain/links.js";
import { MAX_ATTEMPTS, type Attempt } from "../store/attempts.js";
import { limitText } from "../util/limit-text.js";
import { attemptSteps, earlierAttempt } from "./card-facts.js";
import type { JobRun } from "./job-run.js";

const MARKER = /<!-- nightcrew:handoff [^>]*-->/u;
const MAX_REASON_BYTES = 300;

/** A failure in one line, masked and cut short, for the run log. */
function whyFailed(run: JobRun, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return limitText(run.services.mask(text.split("\n", 1)[0] ?? "").trim(), MAX_REASON_BYTES);
}

/**
 * Posts one handoff comment on the pull request, at most once: the comments are listed first, and the comment is posted
 * only when none of the crew's own carries its marker, so a crash and a resume never post it twice and never skip it.
 * A marker in a comment by any other account does not count: the fork is public, and anyone can copy one. It is best effort:
 * a failure is one `pr.comment` line with the result `skipped`, and nothing else changes. Only a stop of the crew ends
 * it early, and the step then runs again after the restart.
 */
async function post(run: JobRun, kind: HandoffKind, prNumber: number, build: () => string | undefined): Promise<void> {
  const { services, job } = run;
  const { journal, adapters, stop } = services;
  const line = (result: string, extra: Readonly<Record<string, string>> = {}): void =>
    journal.write({ jobId: job.key, agent: "supervisor", event: "pr.comment", result, data: { kind, pr: prNumber, ...extra } });
  try {
    const body = build();
    const marker = body === undefined ? undefined : MARKER.exec(body)?.[0];
    if (body === undefined || marker === undefined) {
      line("skipped", { reason: "a fact of the comment was not recorded or does not fit its pattern" });
      return;
    }
    const own = await adapters.codeHost.ownLogin();
    const comments = await adapters.codeHost.pullRequestComments(prNumber);
    if (comments.some(({ author, body: text }) => author === own && text.includes(marker))) {
      line("already_posted");
      return;
    }
    await adapters.codeHost.commentOnPullRequest({ number: prNumber, body });
  } catch (error) {
    if (stop.cancel.aborted) throw error;
    line("skipped", { reason: whyFailed(run, error) });
    return;
  }
  line("posted");
  await services.hooks.reached(`pr.comment:${kind}`);
}

const linksOf = ({ services }: JobRun) => linkSettingsOf({ githubRepo: services.githubRepo, sonarProject: services.sonarProject });

const reviewerReasons = (run: JobRun, attempt: Attempt): string[] =>
  run.services.store.findings
    .ofAttempt(attempt.id)
    .filter(({ source, text }) => source === "reviewer" && text !== NO_REASON)
    .map(({ text }) => text);

function earlierOf(run: JobRun, attempt: Attempt): EarlierCandidate | undefined {
  const { services, job } = run;
  const before = earlierAttempt(run, attempt);
  if (before === undefined) return undefined;
  const sha = attemptSteps(services.folders.runs, job.key, before.id).get("fix")?.["sha"];
  const known = typeof sha === "string" ? sha : undefined;
  const pushed = known !== undefined && services.store.intents.find(job.key, "push", known)?.result === known;
  return {
    number: before.number,
    status: before.status,
    detail: before.detail,
    findingSources: services.store.findings.ofAttempt(before.id).map(({ source }) => source),
    ...(known === undefined ? {} : { sha: known }),
    pushed,
    reviewerReasons: reviewerReasons(run, before),
  };
}

/** After the pull request opened: the Reviewer's verdict on this candidate, and the failed candidate before it. */
export function postReviewHandoff(run: JobRun, prNumber: number): Promise<void> {
  return post(run, "review", prNumber, () => {
    const { services, job } = run;
    const { attempt } = run;
    const { model, promptVersion } = services.adapters.reviewer;
    const verdict = services.store.reviews.find({ sha: run.candidateSha, model, promptVersion });
    if (verdict === undefined) return undefined;
    const at = attemptSteps(services.folders.runs, job.key, attempt.id).get("review")?.["reviewed_at"];
    const earlier = earlierOf(run, attempt);
    return reviewComment(
      {
        attemptId: attempt.id,
        candidate: { number: attempt.number, of: MAX_ATTEMPTS },
        approved: verdict.approved,
        ...(typeof at === "string" ? { at } : {}),
        reasons: reviewerReasons(run, attempt),
        ...(earlier === undefined ? {} : { earlier }),
      },
      linksOf(run),
      services.mask,
    );
  });
}

/** After a gate read on the tested head of a pull request: passed or failed, on that commit. */
export function postGateHandoff(run: JobRun, passed: boolean): Promise<void> {
  const prNumber = run.prNumber;
  return post(run, "gate", prNumber, () => {
    const { services, attempt } = run;
    return gateComment(
      {
        attemptId: attempt.id,
        candidate: { number: attempt.number, of: MAX_ATTEMPTS },
        sha: run.candidateSha,
        passed,
        prNumber,
        ...(services.sonarProject === undefined ? {} : { sonarProject: services.sonarProject }),
      },
      linksOf(run),
    );
  });
}
