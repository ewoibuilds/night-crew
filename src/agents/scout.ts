import { NoAnswerError } from "../adapters/ask.js";
import type { FoundIssue } from "../adapters/types.js";
import { askAdapter, type CrewServices } from "../omega/services.js";
import type { IssueFacts } from "../store/jobs.js";

export interface ScoutReport {
  readonly issues: readonly IssueFacts[];
  /** Undefined when SonarQube gave no number. The report then says so. */
  readonly openIssues: number | undefined;
}

function isIssue(value: FoundIssue): boolean {
  const { issueKey, rule, severity, file, line, message } = (value ?? {}) as Partial<FoundIssue>;
  return [issueKey, rule, severity, file].every((text) => typeof text === "string" && text !== "") && Number.isInteger(line) && typeof message === "string";
}

export async function countOpenIssues(services: CrewServices): Promise<number | undefined> {
  const question = { what: "the number of open issues", call: () => services.adapters.gate.countOpenIssues(), accept: Number.isInteger };
  return askAdapter(services, question).catch((error: unknown) => {
    if (error instanceof NoAnswerError) return undefined;
    throw error;
  });
}

export async function scout(services: CrewServices): Promise<ScoutReport> {
  const { issues, worktrees } = services.adapters;
  const found = await askAdapter(services, {
    what: "the open issues",
    call: () => issues.openIssues(),
    accept: (list) => Array.isArray(list) && list.every(isIssue),
  });
  const facts: IssueFacts[] = [];
  for (const issue of found) {
    const fileHash = await worktrees.mainFileHash(issue.file);
    if (fileHash !== undefined) facts.push({ ...issue, fileHash });
  }
  return { issues: facts, openIssues: await countOpenIssues(services) };
}
