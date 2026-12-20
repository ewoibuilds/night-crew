import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckRun, FoundIssue, GateTarget, PullRequest, PullRequestComment } from "../../src/adapters/types.js";
import type { GateReading } from "../../src/domain/gate.js";
import { writeFileAtomic } from "../../src/util/atomic-file.js";
import { sha256 } from "../../src/util/hash.js";
import { appendLine, readLines } from "../support/files.js";

export type Files = Readonly<Record<string, string>>;

/** What the outside world answers for one issue, per attempt. The last entry also answers later attempts. */
export interface Script {
  readonly open: boolean;
  readonly exitCodes: readonly number[];
  readonly testsPass: readonly boolean[];
  readonly sameBehaviour: readonly boolean[];
  readonly gate: readonly string[];
  readonly approved: readonly boolean[];
  /** The token count of each Fixer or Reviewer run, in order. Null is a run that reported none. */
  readonly fixerTokens?: readonly (number | null)[];
  readonly reviewerTokens?: readonly (number | null)[];
  /** The Fixer's cost estimate per run, in millionths of a dollar. None when the script names none. */
  readonly fixerUsd?: readonly (number | null)[];
  /** The checks the Verifier runs, in order. A failure fails the last one. */
  readonly checks?: readonly string[];
  /** The gate of each update of a branch with main, in order. Without it, an update gets the gate of its branch. */
  readonly updateGate?: readonly string[];
  /** Somebody else's change lands on main right after the pull request opens, so its branch is stale. */
  readonly mainMovesWhenOpened?: boolean;
  /**
   * How many new issues of the job's rule each analysed attempt leaves in its file, in order. None when not named.
   * They sit on the line the issue was on, as when a fix raises the same rule again.
   */
  readonly newIssues?: readonly number[];
}

/** An open issue new on a crew branch, as the fork's CI analysis found it. */
export interface BranchIssue {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface FakePullRequest extends PullRequest {
  readonly branch: string;
  readonly title: string;
  readonly body?: string;
  readonly merges: number;
  /** The commit main moved to when the pull request merged. */
  readonly mergeSha?: string;
}

/** What SonarQube last analysed. It answers for that commit until it has been read `analysisLag` times after main moved on. */
export interface Analysis {
  readonly sha: string;
  readonly issues: readonly FoundIssue[];
  readonly staleReads: number;
}

export interface WorldState {
  readonly issues: readonly FoundIssue[];
  readonly analysis: Analysis;
  readonly analysisLag: number;
  readonly scripts: Readonly<Record<string, Script>>;
  readonly mainSha: string;
  readonly commits: Readonly<Record<string, Files>>;
  readonly branches: Readonly<Record<string, { readonly sha: string; readonly pushes: number }>>;
  readonly pullRequests: readonly FakePullRequest[];
  readonly gates: Readonly<Record<string, GateReading>>;
  /** The parents of each commit that has them. */
  readonly parents?: Readonly<Record<string, readonly string[]>>;
  /**
   * The check runs GitHub lists, keyed by a sha, or `main` for main's head and `head` for any other commit when the
   * sha has none. The nth read of a commit gets the nth list; the last list answers later reads.
   */
  readonly checks?: Readonly<Record<string, readonly (readonly FakeCheckRun[])[]>>;
  /** The ruleset "require branches to be up to date before merging". */
  readonly requireUpToDate?: boolean;
  /** When each commit became a pull request head, by GitHub's clock: the pull request opened, or an update made it. */
  readonly headSince?: Readonly<Record<string, string>>;
  /** The committer date of each commit GitHub made, by its clock. */
  readonly commitTimes?: Readonly<Record<string, string>>;
  /** The gate of main's analysis after each merge, in order. Without it, main stays OK. */
  readonly mainGates?: readonly string[];
  /** The fork's CI never analyses main after a merge, so its gate never comes. */
  readonly mainGateMissing?: boolean;
  /** The open issues new on each analysed crew branch. */
  readonly branchIssues?: Readonly<Record<string, readonly BranchIssue[]>>;
  /** The comments on each pull request's conversation, by its number, oldest first. */
  readonly comments?: Readonly<Record<string, readonly PullRequestComment[]>>;
  /** The login the crew's token belongs to. `crew-bot` when not named. */
  readonly login?: string;
  /** GitHub does not answer `GET /user`. */
  readonly loginFails?: boolean;
  /** GitHub answers every new comment with an error, and keeps none. */
  readonly commentsFail?: boolean;
}

/**
 * A check run as a test writes it. The app is `github-actions` unless named. The run started at `createdAt`, or
 * `startsMs` after its commit became a pull request head (1 s when not named; negative is before).
 */
export interface FakeCheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly app?: string;
  readonly createdAt?: string;
  readonly startsMs?: number;
}

/** The time of what happened before the night: main's commits, and anything that never was a pull request head. */
export const BEFORE_THE_NIGHT = "2026-12-01T00:00:00.000Z";

export const DEFAULT_APP = "github-actions";

/** What a commit's checks are when a test names none: the fork's CI passed. */
export const PASSING_CHECKS: readonly FakeCheckRun[] = [
  { name: "SonarCloud Code Analysis", status: "completed", conclusion: "success", app: "sonarqubecloud" },
  { name: "tests", status: "completed", conclusion: "success" },
];

export const GOOD: Script = {
  open: true,
  exitCodes: [0],
  testsPass: [true],
  sameBehaviour: [true],
  gate: ["OK"],
  approved: [true],
};

export const answer = <T>(answers: readonly T[], number: number): T => {
  const value = answers[Math.min(number, answers.length) - 1];
  if (value === undefined) throw new Error("The script has no answer.");
  return value;
};

/** Gate readings are kept per branch, as SonarQube keeps them. No branch is main. */
export const gateKey = ({ sha, branch }: GateTarget): string => `${branch ?? "main"}@${sha}`;

export const commitId = (files: Files, parent: string): string => sha256(JSON.stringify([parent, files])).slice(0, 40);

export interface Call {
  readonly name: string;
  readonly subject: string;
}

/** The outside services as files, so their state survives when the crew is killed. */
export class FakeWorld {
  private readonly stateFile: string;
  private readonly callsFile: string;

  constructor(readonly folder: string) {
    this.stateFile = join(folder, "world.json");
    this.callsFile = join(folder, "calls.log");
  }

  create(issues: readonly { readonly issue: FoundIssue; readonly script: Script }[]): void {
    if (existsSync(this.stateFile)) throw new Error("The world already exists.");
    const files = Object.fromEntries(issues.map(({ issue }) => [issue.file, `unused = 1\nprint("${issue.file}")\n`]));
    const mainSha = commitId(files, "");
    const found = issues.map(({ issue }) => issue);
    this.save({
      issues: found,
      analysis: { sha: mainSha, issues: found, staleReads: 0 },
      analysisLag: 0,
      scripts: Object.fromEntries(issues.map(({ issue, script }) => [issue.issueKey, script])),
      mainSha,
      commits: { [mainSha]: files },
      branches: {},
      pullRequests: [],
      gates: {},
    });
  }

  get state(): WorldState {
    return JSON.parse(readFileSync(this.stateFile, "utf8")) as WorldState;
  }

  change(patch: (state: WorldState) => Partial<WorldState>): void {
    const { state } = this;
    this.save({ ...state, ...patch(state) });
  }

  /** The open issues as SonarQube reports them, with the commit they belong to. Each read of an old analysis counts. */
  analysedIssues(): { readonly commit: string; readonly issues: readonly FoundIssue[] } {
    const { mainSha, issues, analysis, analysisLag } = this.state;
    if (analysis.sha !== mainSha && analysis.staleReads < analysisLag) {
      this.change(() => ({ analysis: { ...analysis, staleReads: analysis.staleReads + 1 } }));
      return { commit: analysis.sha, issues: analysis.issues };
    }
    this.change(() => ({ analysis: { sha: mainSha, issues, staleReads: 0 } }));
    return { commit: mainSha, issues };
  }

  /**
   * The fork's CI: the first push of a crew branch is analysed once, and its gate comes from the issue's script. The
   * nth analysed attempt of an issue gets the nth gate answer. A branch of no scripted job is not analysed.
   */
  analysePush(branch: string, sha: string): void {
    const prefix = "nightcrew/";
    if (!branch.startsWith(prefix)) return;
    const issue = branch.slice(prefix.length, branch.indexOf("."));
    if (this.state.scripts[issue] === undefined) return;
    this.count("analyse", `${issue} ${branch}`);
    const number = new Set(this.calls("analyse").map(({ subject }) => subject).filter((subject) => subject.startsWith(`${issue} `))).size;
    const status = answer(this.script(issue).gate, number);
    const problems = status === "OK" ? [] : ["SonarQube: a new issue appeared"];
    const found = this.state.issues.find(({ issueKey }) => issueKey === issue);
    const count = answer(this.script(issue).newIssues ?? [0], number);
    const added: BranchIssue[] =
      found === undefined ? [] : Array.from({ length: count }, () => ({ rule: found.rule, file: found.file, line: found.line, message: found.message }));
    this.change(({ gates, branchIssues }) => ({
      gates: { ...gates, [gateKey({ sha, branch })]: { sha, status, complete: true, problems } },
      branchIssues: { ...branchIssues, [branch]: added },
    }));
  }

  /** An update of a branch with main is analysed by the fork's CI, as a push is. */
  analyseUpdate(branch: string, sha: string): void {
    const prefix = "nightcrew/";
    if (!branch.startsWith(prefix)) return;
    const issue = branch.slice(prefix.length, branch.indexOf("."));
    if (this.state.scripts[issue] === undefined) return;
    this.count("analyse_update", `${issue} ${sha}`);
    const pushed = [...new Set(this.calls("analyse").map(({ subject }) => subject).filter((subject) => subject.startsWith(`${issue} `)))];
    const updates = this.calls("analyse_update").filter(({ subject }) => subject.startsWith(`${issue} `)).length;
    const script = this.script(issue);
    const status = script.updateGate === undefined ? answer(script.gate, pushed.indexOf(`${issue} ${branch}`) + 1) : answer(script.updateGate, updates);
    const problems = status === "OK" ? [] : ["SonarQube: a new issue appeared"];
    this.change(({ gates }) => ({ gates: { ...gates, [gateKey({ sha, branch })]: { sha, status, complete: true, problems } } }));
  }

  /** The fork's CI analyses main after a merge. The nth analysis of main gets the nth answer of `mainGates`. */
  analyseMain(sha: string): void {
    if (this.state.mainGateMissing === true) return;
    this.count("analyse_main", sha);
    const status = answer(this.state.mainGates ?? ["OK"], this.calls("analyse_main").length);
    const problems = status === "OK" ? [] : ["SonarQube: new_coverage is 61.0 (ERROR, the limit is LT 80)"];
    this.change(({ gates }) => ({ gates: { ...gates, [gateKey({ sha })]: { sha, status, complete: true, problems } } }));
  }

  /** A commit with its parents. Its id depends on both, as a commit's does. */
  addCommit(files: Files, parents: readonly string[]): string {
    const sha = commitId(files, parents.join(" "));
    this.change((state) => ({ commits: { ...state.commits, [sha]: files }, parents: { ...state.parents, [sha]: parents } }));
    return sha;
  }

  /** Somebody else's change lands on main. */
  commitOnMain(change: (files: Files) => Files): string {
    const { mainSha } = this.state;
    const sha = this.addCommit(change(this.files(mainSha)), [mainSha]);
    this.change(() => ({ mainSha: sha }));
    return sha;
  }

  parentsOf(sha: string): readonly string[] {
    return this.state.parents?.[sha] ?? [];
  }

  /** The commit itself and every commit it comes from, nearest first. */
  ancestors(sha: string): string[] {
    const seen: string[] = [];
    const queue = [sha];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (seen.includes(next)) continue;
      seen.push(next);
      queue.push(...this.parentsOf(next));
    }
    return seen;
  }

  isAncestor(ancestor: string, sha: string): boolean {
    return this.ancestors(sha).includes(ancestor);
  }

  /**
   * Main's files with the changes `head` made since the commit both come from. Undefined when both changed the same file.
   * Without a common commit, head's files win.
   */
  mergeFiles(main: string, head: string): Files | undefined {
    const onMain = new Set(this.ancestors(main));
    const base = this.ancestors(head).find((sha) => onMain.has(sha));
    const ours = this.files(main);
    const theirs = this.files(head);
    if (base === undefined) return { ...ours, ...theirs };
    const before = this.files(base);
    const merged: Record<string, string> = { ...ours };
    for (const file of new Set([...Object.keys(before), ...Object.keys(theirs)])) {
      if (before[file] === theirs[file]) continue;
      if (before[file] !== ours[file] && ours[file] !== theirs[file]) return undefined;
      if (theirs[file] === undefined) delete merged[file];
      else merged[file] = theirs[file];
    }
    return merged;
  }

  /** The check runs of a commit as GitHub lists them now. Each read counts. */
  checkRuns(sha: string): readonly CheckRun[] {
    this.count("check_runs", sha);
    const reads = this.calls("check_runs").filter(({ subject }) => subject === sha).length;
    const { checks, mainSha } = this.state;
    const answers = checks?.[sha] ?? checks?.[sha === mainSha ? "main" : "head"] ?? [PASSING_CHECKS];
    const since = Date.parse(this.state.headSince?.[sha] ?? BEFORE_THE_NIGHT);
    return answer(answers, reads).map(({ name, status, conclusion, app, createdAt, startsMs }) => ({
      name,
      status,
      conclusion,
      app: app ?? DEFAULT_APP,
      createdAt: createdAt ?? new Date(since + (startsMs ?? 1_000)).toISOString(),
    }));
  }

  /** GitHub's clock stamps a commit it made, and the moment a commit became a pull request head. */
  stamp(sha: string, at: string, made: boolean): void {
    this.change(({ headSince, commitTimes }) => ({
      headSince: { ...headSince, [sha]: at },
      ...(made ? { commitTimes: { ...commitTimes, [sha]: at } } : {}),
    }));
  }

  script(issueKey: string): Script {
    const script = this.state.scripts[issueKey];
    if (script === undefined) throw new Error(`No script for ${issueKey}.`);
    return script;
  }

  files(sha: string): Files {
    const files = this.state.commits[sha];
    if (files === undefined) throw new Error(`No commit ${sha}.`);
    return files;
  }

  count(name: string, subject: string): void {
    appendLine(this.callsFile, `${name}\t${subject}`);
  }

  calls(name?: string): Call[] {
    const all = readLines(this.callsFile).map((line) => line.split("\t"));
    return all.map(([call = "", subject = ""]) => ({ name: call, subject })).filter((call) => name === undefined || call.name === name);
  }

  private save(state: WorldState): void {
    writeFileAtomic(this.stateFile, JSON.stringify(state, null, 1));
  }
}
