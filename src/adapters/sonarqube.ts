import type { GateReading } from "../domain/gate.js";
import type { Mask } from "../runlog/mask.js";
import type { Clock } from "../util/clock.js";
import { arrayOf, HttpClient, isCount, isObject, isString, type HttpLimited, type HttpRetry, type Query } from "./http.js";
import type { AnalysedIssues, FoundIssue, GateTarget, IssueSource, NewIssue, QualityGate } from "./types.js";

export interface SonarSettings {
  /** NIGHTCREW_SONAR_URL, a scheme and a host. */
  readonly url: string;
  /** NIGHTCREW_SONAR_PROJECT. */
  readonly project: string;
  /** NIGHTCREW_SONAR_TOKEN. It only reads: the analysis runs in the fork's CI. */
  readonly token: string;
}

export interface SonarOptions {
  readonly settings: SonarSettings;
  readonly clock: Pick<Clock, "now" | "sleep">;
  readonly signal: AbortSignal;
  readonly mask: Mask;
  readonly timeoutMs?: number;
  /** One call per retry of a read, for its log line. */
  readonly onRetry?: (retry: HttpRetry) => void;
  /** One call per wait for a rate limit, for its log line. */
  readonly onLimited?: (limited: HttpLimited) => void;
}

const PAGE_SIZE = 500;
/** SonarQube returns no issue past the 10,000th. A longer list cannot be read whole. */
const MAX_ISSUES = 10_000;
const SEVERITIES: ReadonlySet<string> = new Set(["INFO", "MINOR", "MAJOR", "CRITICAL", "BLOCKER"]);
const OPEN_STATUSES: ReadonlySet<string> = new Set(["OPEN", "CONFIRMED"]);
const CLOSED_STATUSES: ReadonlySet<string> = new Set(["ACCEPTED", "FALSE_POSITIVE", "FIXED", "CLOSED"]);

interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly hash?: string;
  readonly issueStatus: string;
  readonly impacts: readonly unknown[];
}

interface IssuePage {
  readonly total: number;
  readonly issues: readonly SonarIssue[];
}

interface Analyses {
  readonly analyses: readonly { readonly revision?: string }[];
}

interface ListedBranch {
  readonly name: string;
  readonly commit?: { readonly sha?: string };
}

interface BranchList {
  readonly branches: readonly ListedBranch[];
}

interface Condition {
  readonly status: string;
  readonly metricKey?: string;
  readonly comparator?: string;
  readonly errorThreshold?: string;
  readonly actualValue?: string;
}

interface ProjectStatus {
  readonly projectStatus: { readonly status: string; readonly conditions?: readonly Condition[] };
}

const isText = (value: unknown): value is string => isString(value) && value !== "";
const optional = (value: unknown, check: (item: unknown) => boolean): boolean => value === undefined || check(value);

const isImpact = (value: unknown): value is Record<string, unknown> =>
  isObject(value) && isText(value["softwareQuality"]) && isText(value["severity"]);

function isSonarIssue(value: unknown): value is SonarIssue {
  if (!isObject(value)) return false;
  const { key, rule, severity, component, line, message, hash, issueStatus, impacts } = value;
  return (
    isText(key) &&
    isText(rule) &&
    isString(severity) &&
    SEVERITIES.has(severity) &&
    isText(component) &&
    optional(line, (item) => Number.isInteger(item) && (item as number) >= 1) &&
    isString(message) &&
    optional(hash, isString) &&
    isText(issueStatus) &&
    arrayOf(isImpact)(impacts)
  );
}

/** `paging.total` where the answer has it, else `total`. */
function totalOf(value: Record<string, unknown>): number | undefined {
  const paging = value["paging"];
  const total = isObject(paging) ? paging["total"] : value["total"];
  return isCount(total) ? total : undefined;
}

function isIssuePage(value: unknown): value is IssuePage {
  return isObject(value) && totalOf(value) !== undefined && arrayOf(isSonarIssue)(value["issues"]);
}

const isAnalyses = (value: unknown): value is Analyses =>
  isObject(value) && arrayOf((item): item is { revision?: string } => isObject(item) && optional(item["revision"], isText))(value["analyses"]);

const isListedBranch = (value: unknown): value is ListedBranch =>
  isObject(value) &&
  isText(value["name"]) &&
  optional(value["commit"], (commit) => isObject(commit) && optional(commit["sha"], isText));

const isBranchList = (value: unknown): value is BranchList => isObject(value) && arrayOf(isListedBranch)(value["branches"]);

const isCondition = (value: unknown): value is Condition =>
  isObject(value) &&
  isText(value["status"]) &&
  ["metricKey", "comparator", "errorThreshold", "actualValue"].every((name) => optional(value[name], isString));

const isProjectStatus = (value: unknown): value is ProjectStatus =>
  isObject(value) &&
  isObject(value["projectStatus"]) &&
  isText(value["projectStatus"]["status"]) &&
  optional(value["projectStatus"]["conditions"], arrayOf(isCondition));

/** SonarQube Cloud as the issue source and the quality gate. It only reads; the fork's CI runs the analysis. */
export class SonarQube implements IssueSource, QualityGate {
  private readonly http: HttpClient;
  private readonly project: string;

  constructor({ settings, clock, signal, mask, timeoutMs, onRetry, onLimited }: SonarOptions) {
    this.project = settings.project;
    this.http = new HttpClient({
      origin: settings.url,
      service: "SonarQube",
      credential: { variable: "NIGHTCREW_SONAR_TOKEN", token: settings.token },
      clock,
      signal,
      mask,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(onRetry === undefined ? {} : { onRetry }),
      ...(onLimited === undefined ? {} : { onLimited }),
    });
  }

  /** One read of the project's quality gate, with no retry: the probe while SonarQube is out. */
  async ping(): Promise<void> {
    await this.http.request({ path: "/api/qualitygates/project_status", query: { projectKey: this.project }, accept: [404], retry: false });
  }

  /**
   * The open issues of main's newest analysis, every page of them. When a new analysis lands while the pages are
   * read, the list mixes two analyses, so it is no answer.
   */
  async openIssues(): Promise<AnalysedIssues> {
    const commit = await this.revision();
    if (commit === undefined) throw this.http.noAnswer("main has no analysis with a commit");
    const found: FoundIssue[] = [];
    let skipped = 0;
    for (const issue of await this.everyOpenIssue({ componentKeys: this.project }, "main")) {
      if (issue.line === undefined) skipped += 1;
      else found.push(this.toFound(issue, issue.line));
    }
    if ((await this.revision()) !== commit) throw this.http.noAnswer("a new analysis of main landed while the issues were read");
    return { commit, issues: found, skipped };
  }

  /**
   * The open issues new on a crew branch in one file. A crew branch is a short branch, so the search lists only the
   * issues new on it. An issue of another file, or with a status the crew does not know, is no answer.
   */
  async newIssues(branch: string, file: string): Promise<readonly NewIssue[]> {
    const component = `${this.project}:${file}`;
    const found: NewIssue[] = [];
    for (const issue of await this.everyOpenIssue({ componentKeys: component, branch }, `${file} on ${branch}`)) {
      if (issue.component !== component) throw this.http.noAnswer(`the issue ${issue.key} is not in ${file}`);
      if (CLOSED_STATUSES.has(issue.issueStatus)) continue;
      if (!OPEN_STATUSES.has(issue.issueStatus)) throw this.http.noAnswer(`the issue ${issue.key} has the unknown status ${issue.issueStatus}`);
      const line = issue.line === undefined ? {} : { line: issue.line };
      found.push({ rule: this.http.mask(issue.rule), ...line, message: this.http.mask(issue.message) });
    }
    return found;
  }

  async isOpen(issueKey: string): Promise<boolean> {
    const { issues } = await this.issuePage({ issues: issueKey, ps: 1 });
    if (issues.length === 0) return false;
    const [issue] = issues;
    if (issues.length > 1 || issue?.key !== issueKey) throw this.http.noAnswer(`the search for ${issueKey} found another issue`);
    if (OPEN_STATUSES.has(issue.issueStatus)) return true;
    if (CLOSED_STATUSES.has(issue.issueStatus)) return false;
    throw this.http.noAnswer(`the issue ${issueKey} has the unknown status ${issue.issueStatus}`);
  }

  /**
   * The gate of the newest analysis of the branch. It is complete only when that analysis is of exactly this
   * commit, before and after the gate is read: one commit's gate is never taken for another's. A branch's analysed
   * commit comes from the branch list, as SonarQube keeps no analysis history for a short branch.
   */
  async read({ sha, branch }: GateTarget): Promise<GateReading | undefined> {
    const before = await this.revision(branch);
    if (before === undefined) return undefined;
    if (before !== sha) return { sha: before, status: "NONE", complete: false, problems: [`the newest analysis is of ${before}`] };
    const status = await this.http.getJson(
      { path: "/api/qualitygates/project_status", query: { projectKey: this.project, branch }, accept: [404] },
      isProjectStatus,
      "the quality gate",
    );
    if (status === undefined) return undefined;
    const after = await this.revision(branch);
    const { status: gate } = status.projectStatus;
    if (after !== sha) return { sha, status: gate, complete: false, problems: [`a newer analysis of ${after ?? "nothing"} landed`] };
    return { sha, status: gate, complete: true, problems: this.problemsOf(status) };
  }

  /**
   * The gate of main's newest analysis, with the commit it looked at. It is complete only when that analysis is still
   * the newest after the gate is read, so the gate belongs to that commit.
   */
  async mainGate(): Promise<GateReading | undefined> {
    const before = await this.revision();
    if (before === undefined) return undefined;
    const status = await this.http.getJson(
      { path: "/api/qualitygates/project_status", query: { projectKey: this.project }, accept: [404] },
      isProjectStatus,
      "the quality gate of main",
    );
    if (status === undefined) return undefined;
    const after = await this.revision();
    const { status: gate } = status.projectStatus;
    if (after !== before) return { sha: before, status: gate, complete: false, problems: [`a newer analysis of ${after ?? "nothing"} landed`] };
    return { sha: before, status: gate, complete: true, problems: this.problemsOf(status) };
  }

  async countOpenIssues(): Promise<number> {
    return (await this.issuePage({ componentKeys: this.project, resolved: false, ps: 1 })).total;
  }

  /** For the probe: the commit main's newest analysis looked at, and its gate. */
  async mainStatus(): Promise<{ readonly revision: string | undefined; readonly status: string | undefined }> {
    const revision = await this.revision();
    const status = await this.http.getJson(
      { path: "/api/qualitygates/project_status", query: { projectKey: this.project }, accept: [404] },
      isProjectStatus,
      "the quality gate of main",
    );
    return { revision, status: status?.projectStatus.status };
  }

  /**
   * The commit of the newest analysis of a branch, or of main without one. Undefined when there is none. A crew
   * branch is a short branch, and SonarQube refuses `project_analyses/search` for it, so its commit is read from the
   * branch list.
   */
  private async revision(branch?: string): Promise<string | undefined> {
    if (branch !== undefined) return this.branchRevision(branch);
    const answer = await this.http.getJson(
      { path: "/api/project_analyses/search", query: { project: this.project, branch, ps: 1 }, accept: [404] },
      isAnalyses,
      "the newest analysis",
    );
    return answer?.analyses[0]?.revision;
  }

  /** The commit the branch list gives for exactly this branch. Undefined when it is not listed or has no analysis. */
  private async branchRevision(branch: string): Promise<string | undefined> {
    const answer = await this.http.getJson(
      { path: "/api/project_branches/list", query: { project: this.project }, accept: [404] },
      isBranchList,
      "the analysed branches",
    );
    const listed = answer?.branches.filter(({ name }) => name === branch) ?? [];
    if (listed.length > 1) throw this.http.noAnswer(`SonarQube lists the branch ${branch} twice`);
    return listed[0]?.commit?.sha;
  }

  /**
   * Every unresolved issue the search finds, read page by page. A count that changes between pages, an empty page, an
   * issue that comes twice or a list SonarQube cannot give whole is no answer.
   */
  private async everyOpenIssue(query: Query, where: string): Promise<SonarIssue[]> {
    const all: SonarIssue[] = [];
    const keys = new Set<string>();
    let total: number | undefined;
    for (let page = 1; total === undefined || (page - 1) * PAGE_SIZE < total; page += 1) {
      const answer = await this.issuePage({ ...query, resolved: false, ps: PAGE_SIZE, p: page });
      if (answer.total > MAX_ISSUES) throw this.http.noAnswer(`${where} has ${answer.total} open issues, and only ${MAX_ISSUES} can be read`);
      if (total !== undefined && answer.total !== total) throw this.http.noAnswer("the number of open issues changed while they were read");
      total = answer.total;
      if (answer.issues.length === 0 && keys.size < total) throw this.http.noAnswer(`page ${page} of the open issues is empty`);
      for (const issue of answer.issues) {
        if (keys.has(issue.key)) throw this.http.noAnswer(`the issue ${issue.key} came twice`);
        keys.add(issue.key);
        all.push(issue);
      }
    }
    if (keys.size !== total) throw this.http.noAnswer(`${keys.size} open issues were read, and SonarQube counts ${total}`);
    return all;
  }

  private async issuePage(query: Query): Promise<{ readonly total: number; readonly issues: readonly SonarIssue[] }> {
    const answer = await this.http.getJson({ path: "/api/issues/search", query }, isIssuePage, "the open issues");
    if (answer === undefined) throw this.http.noAnswer("the issue search answered nothing");
    return { total: totalOf(answer as unknown as Record<string, unknown>) ?? 0, issues: answer.issues };
  }

  private toFound(issue: SonarIssue, line: number): FoundIssue {
    const prefix = `${this.project}:`;
    const file = issue.component.startsWith(prefix) ? issue.component.slice(prefix.length) : "";
    if (file === "") throw this.http.noAnswer(`the issue ${issue.key} belongs to another project`);
    return { issueKey: issue.key, rule: issue.rule, severity: issue.severity, file, line, message: issue.message };
  }

  private problemsOf({ projectStatus }: ProjectStatus): string[] {
    const { conditions = [] } = projectStatus;
    return conditions.filter((condition) => condition.status !== "OK").map((condition) => this.describe(condition));
  }

  private describe({ metricKey, comparator, errorThreshold, actualValue, status }: Condition): string {
    const text = `SonarQube: ${metricKey ?? "a condition"} is ${actualValue ?? "unknown"} (${status}, the limit is ${comparator ?? ""} ${errorThreshold ?? ""})`;
    return this.http.mask(text.replace(/\s+/gu, " "));
  }
}
