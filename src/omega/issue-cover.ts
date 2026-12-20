import { isPullRequest, NoAnswerError } from "../adapters/ask.js";
import { coverByState } from "../domain/job-key.js";
import type { Job } from "../store/jobs.js";
import { askAdapter, type CrewServices } from "./services.js";

/** A job of the same issue whose pull request covers it. `asked` names what GitHub said, when it was asked. */
export interface Cover {
  readonly job: Job;
  readonly prNumber: number | null;
  readonly asked?: "open" | "merged" | "no_answer";
}

/** What GitHub shows about a held job's pull request now. No answer counts as open, so no duplicate opens. */
async function askedStatus(services: CrewServices, number: number): Promise<"open" | "merged" | "closed" | "no_answer"> {
  try {
    const found = await askAdapter(services, {
      what: "the pull request",
      call: () => services.adapters.codeHost.pullRequest(number),
      accept: isPullRequest,
    });
    return found.status;
  } catch (error) {
    if (error instanceof NoAnswerError) return "no_answer";
    throw error;
  }
}

/**
 * The job whose pull request already covers the issue, other than `exceptKey`, or undefined when none does and a new
 * job may go on. The crew's own records decide first; GitHub is asked only about a held job's pull request, which a
 * person may have closed. One closed without a merge covers nothing.
 */
export async function coveringJob(services: CrewServices, issueKey: string, exceptKey?: string): Promise<Cover | undefined> {
  const { store, adapters } = services;
  const now = adapters.clock.now();
  const others = store.jobs.ofIssue(issueKey).filter(({ key }) => key !== exceptKey);
  const judged = others.map((job) => ({ job, cover: coverByState(job, store.jobs.updatedAt(job.key), now) }));
  const known = judged.find(({ cover }) => cover === "covered");
  if (known !== undefined) return { job: known.job, prNumber: known.job.prNumber };
  for (const { job, cover } of judged) {
    if (cover !== "ask" || job.prNumber === null) continue;
    const asked = await askedStatus(services, job.prNumber);
    if (asked !== "closed") return { job, prNumber: job.prNumber, asked };
  }
  return undefined;
}
