import { isText, NoAnswerError } from "../adapters/ask.js";
import type { AnalysedIssues, FoundIssue } from "../adapters/types.js";
import { askAdapter, pause, type CrewServices } from "../omega/services.js";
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

const isAnalysis = (value: AnalysedIssues): boolean =>
  typeof value?.commit === "string" &&
  value.commit !== "" &&
  Array.isArray(value.issues) &&
  value.issues.every(isIssue) &&
  Number.isInteger(value.skipped) &&
  value.skipped >= 0;

/** Issues without a line cannot be given to the Fixer. They are left out, and the log says how many. */
function recordSkipped({ journal }: CrewServices, { commit, skipped }: AnalysedIssues): void {
  if (skipped === 0) return;
  journal.write({
    agent: "scout",
    event: "scout.skipped",
    result: `${skipped} open issue(s) without a line were left out`,
    data: { analysed: commit, skipped },
  });
}

function readIssues(services: CrewServices): Promise<AnalysedIssues> {
  return askAdapter(services, { what: "the open issues", call: () => services.adapters.issues.openIssues(), accept: isAnalysis });
}

function mainHead(services: CrewServices): Promise<string> {
  return askAdapter(services, { what: "the head of main", call: () => services.adapters.codeHost.mainHead(), accept: isText });
}

/** Every issue of an analysis of main's head, with the hash of its file on the fetched main. */
async function onHead(services: CrewServices, found: readonly FoundIssue[], main: string): Promise<IssueFacts[]> {
  const facts: IssueFacts[] = [];
  for (const issue of found) {
    const fileHash = await services.adapters.worktrees.fileHash(issue.file, main);
    if (fileHash !== undefined) facts.push({ ...issue, fileHash });
  }
  return facts;
}

/** The issues of an old analysis whose file is the same in the analysed commit and on main, with the analysed hash. */
async function unchangedSince(services: CrewServices, { commit, issues }: AnalysedIssues, head: string, main: string): Promise<IssueFacts[]> {
  const { worktrees } = services.adapters;
  const facts: IssueFacts[] = [];
  for (const issue of issues) {
    const analysed = await worktrees.fileHash(issue.file, commit);
    const onMain = await worktrees.fileHash(issue.file, main);
    if (analysed !== undefined && analysed === onMain) facts.push({ ...issue, fileHash: analysed });
  }
  services.journal.write({
    agent: "scout",
    event: "scout.stale",
    result: `the analysis of main's head did not come in time, ${facts.length} of ${issues.length} issues kept`,
    data: { analysed: commit, head, kept: facts.length, dropped: issues.length - facts.length },
  });
  return facts;
}

/**
 * Reads the open issues of the analysis of main's head. While SonarQube still answers for an older commit, the scout
 * waits for the new analysis until the gate deadline, counted from `startedAt`. After the deadline it keeps only the
 * issues of files that did not change since the analysed commit. Returns undefined when a stop cut the wait short.
 * Main is fetched once, when the issues are kept, and every file is hashed from that fetched commit.
 */
export async function scout(services: CrewServices, startedAt: string): Promise<ScoutReport | undefined> {
  const { adapters, limits, journal } = services;
  const deadline = Date.parse(startedAt) + limits.gateTimeoutMs;
  let waiting = false;
  for (;;) {
    const found = await readIssues(services);
    const head = await mainHead(services);
    let facts: IssueFacts[] | undefined;
    if (found.commit === head) facts = await onHead(services, found.issues, await adapters.worktrees.fetchMain());
    else if (adapters.clock.now().getTime() >= deadline) facts = await unchangedSince(services, found, head, await adapters.worktrees.fetchMain());
    if (facts !== undefined) {
      recordSkipped(services, found);
      return { issues: facts, openIssues: await countOpenIssues(services) };
    }
    if (!waiting) {
      const data = { analysed: found.commit, head, until: new Date(deadline).toISOString() };
      journal.write({ agent: "scout", event: "scout.waiting", result: "SonarQube has not analysed main's head yet", data });
      waiting = true;
    }
    if (!(await pause(services, Math.min(limits.gatePollMs, deadline - adapters.clock.now().getTime())))) return undefined;
  }
}
