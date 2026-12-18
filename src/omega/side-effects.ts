import { CredentialError, isPullRequest, isText, NoAnswerError, orMissing } from "../adapters/ask.js";
import { HeadChangedError, type PullRequest } from "../adapters/types.js";
import { pullRequestTitle } from "../domain/job-key.js";
import { refuseMerge, type MergeRefusal } from "../domain/merge-check.js";
import type { Intent, IntentKind } from "../store/intents.js";
import type { JobRun } from "./job-run.js";
import { askAdapter, timeOf } from "./services.js";
import { readGate } from "./read-gate.js";

/** What the outside service shows right now about a push, a pull request or a merge. */
export type Evidence =
  | { readonly kind: "done"; readonly result: string }
  | { readonly kind: "not_done" }
  | ({ readonly kind: "refused" } & MergeRefusal);

export interface SideEffect {
  readonly kind: IntentKind;
  readonly look: () => Promise<Evidence>;
  readonly check: () => Promise<MergeRefusal | undefined>;
  readonly act: () => Promise<unknown>;
}

const NO_CHECK = async (): Promise<undefined> => undefined;

export function judgeBranch(head: string | undefined, sha: string): Evidence {
  if (head === undefined) return { kind: "not_done" };
  if (head === sha) return { kind: "done", result: sha };
  return { kind: "refused", reason: "conflict", note: `the remote branch is at ${head}, not at ${sha}` };
}

export function judgeFoundPullRequest(found: PullRequest | undefined): Evidence {
  if (found === undefined) return { kind: "not_done" };
  if (found.status === "closed") return { kind: "refused", reason: "unexplained", note: `pull request ${found.number} was closed` };
  return { kind: "done", result: String(found.number) };
}

export function judgeMerged({ number, status, headSha }: PullRequest, sha: string): Evidence {
  if (status === "open") return { kind: "not_done" };
  if (status === "merged" && headSha === sha) return { kind: "done", result: sha };
  const what = status === "merged" ? `was merged at ${headSha}, not at the verified ${sha}` : "was closed without a merge";
  return { kind: "refused", reason: "unexplained", note: `pull request ${number} ${what}` };
}

/** Reads the three facts a merge depends on, and returns why it must not happen. */
export async function checkMerge(run: JobRun): Promise<MergeRefusal | undefined> {
  const { services } = run;
  const { codeHost } = services.adapters;
  const head = await askAdapter(services, {
    what: "the pull request",
    call: () => codeHost.pullRequest(run.prNumber),
    accept: isPullRequest,
  });
  // The analysis of the attempt branch. The pull request analysis is never waited for.
  const gate = await readGate(services, { sha: head.headSha, branch: run.branch });
  const mainSha = await askAdapter(services, { what: "the head of main", call: () => codeHost.mainHead(), accept: isText });
  return refuseMerge({ verifiedSha: run.candidateSha, verifiedMainSha: run.baseSha, headSha: head.headSha, mainSha, gate });
}

export function sideEffect(run: JobRun, kind: IntentKind): SideEffect {
  const { services, job, candidateSha: sha } = run;
  const { codeHost } = services.adapters;
  const { branch } = run;
  if (kind === "push") {
    return {
      kind,
      look: async () =>
        judgeBranch(
          await askAdapter(services, { what: "the remote branch", call: () => codeHost.branchHead(branch), accept: orMissing(isText) }),
          sha,
        ),
      check: NO_CHECK,
      act: () => codeHost.push({ context: run.context("supervisor", "push"), branch, sha }),
    };
  }
  if (kind === "open_pr") {
    return {
      kind,
      look: async () =>
        judgeFoundPullRequest(
          await askAdapter(services, {
            what: "the pull request of the branch",
            call: () => codeHost.findPullRequest(branch),
            accept: orMissing(isPullRequest),
          }),
        ),
      check: NO_CHECK,
      act: () =>
        codeHost.openPullRequest({
          branch,
          title: pullRequestTitle(job.rule, job.key),
          body: `Fixes SonarQube issue ${job.issueKey} (${job.rule}) in \`${job.file}\`.\n\nJob key: \`${job.key}\``,
        }),
    };
  }
  return {
    kind,
    look: async () =>
      judgeMerged(
        await askAdapter(services, {
          what: "the pull request",
          call: () => codeHost.pullRequest(run.prNumber),
          accept: isPullRequest,
        }),
        sha,
      ),
    check: () => checkMerge(run),
    act: () => codeHost.merge({ number: run.prNumber, expectedHeadSha: sha }),
  };
}

export type Settled = { readonly done: string } | { readonly refused: MergeRefusal };

function writeIntent(run: JobRun, kind: IntentKind): Intent {
  const { store, journal } = run.services;
  const { job, candidateSha: sha } = run;
  return store.intents.write({ jobKey: job.key, kind, sha, mainSha: run.baseSha }, timeOf(run.services), () =>
    journal.save({ jobId: job.key, agent: "supervisor", event: "intent.written", result: kind, data: { kind, sha } }),
  );
}

export function resolveIntent(run: JobRun, intent: Intent, result: string): void {
  const { store, journal } = run.services;
  store.intents.resolve(intent.id, result, timeOf(run.services), () =>
    journal.save({
      jobId: intent.jobKey,
      agent: "supervisor",
      event: "intent.resolved",
      result: intent.kind,
      data: { kind: intent.kind, outcome: result },
    }),
  );
  journal.publish();
}

/**
 * Does a push, pull request or merge at most once. The intent is saved first, the service is asked what is
 * already there before every try, and only what it shows afterwards counts as done.
 */
export async function settle(run: JobRun, effect: SideEffect): Promise<Settled> {
  const { services, job, candidateSha } = run;
  const { store, journal, hooks, limits, adapters, stop } = services;
  let intent = store.intents.find(job.key, effect.kind, candidateSha);
  if (intent !== undefined && intent.result !== null) return { done: intent.result };

  if (intent === undefined) {
    const refused = await effect.check();
    if (refused !== undefined) return { refused };
    intent = writeIntent(run, effect.kind);
    journal.publish();
    await hooks.reached(`intent:${effect.kind}`);
  }
  let problem: unknown = new Error("the service does not show the change");
  for (let attempt = 0; attempt <= limits.adapterTries; attempt += 1) {
    const seen = await effect.look();
    if (seen.kind === "done") {
      resolveIntent(run, intent, seen.result);
      return { done: seen.result };
    }
    const refused = seen.kind === "refused" ? seen : await effect.check();
    if (refused !== undefined) {
      resolveIntent(run, intent, `refused: ${refused.reason}`);
      return { refused: { reason: refused.reason, note: refused.note } };
    }
    if (attempt === limits.adapterTries) break;
    if (attempt > 0) await adapters.clock.sleep(limits.adapterPauseMs, stop.cancel);
    let called = false;
    try {
      await effect.act();
      called = true;
    } catch (error) {
      stop.cancel.throwIfAborted();
      if (error instanceof CredentialError) throw error;
      if (error instanceof HeadChangedError) {
        resolveIntent(run, intent, "refused: head_changed");
        return { refused: { reason: "head_changed", note: error.message } };
      }
      problem = error;
    }
    if (called) {
      journal.write({ jobId: job.key, agent: "supervisor", event: "effect.done", result: effect.kind, data: { kind: effect.kind } });
      journal.flush();
      await hooks.reached(`effect:${effect.kind}`);
    }
  }
  throw new NoAnswerError(`the ${effect.kind} of ${job.key}`, "unexplained", problem);
}
