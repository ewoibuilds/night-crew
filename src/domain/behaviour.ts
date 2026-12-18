import type { Job } from "../store/jobs.js";

const WORDS: Readonly<Record<string, string>> = { held: "held", broken: "broken", not_covered: "not covered", not_run: "not run" };

/** A behaviour verdict in words. A verdict that is missing or unknown is "not run", never "held". */
export const behaviourWords = (verdict: string | null | undefined): string => WORDS[verdict ?? ""] ?? "not run";

/** Every change without a behaviour proof says so in its pull request. Only `held` is a proof. */
export function pullRequestBody(job: Pick<Job, "issueKey" | "rule" | "file" | "key" | "behaviour">): string {
  const lines = [`Fixes SonarQube issue ${job.issueKey} (${job.rule}) in \`${job.file}\`.`, "", `Job key: \`${job.key}\``];
  if (job.behaviour !== "held") lines.push("", `**No behaviour proof:** the behaviour check returned ${behaviourWords(job.behaviour)}.`);
  return lines.join("\n");
}
