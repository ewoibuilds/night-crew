import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FoundIssue, GateTarget, PullRequest } from "../../src/adapters/types.js";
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
}

export interface FakePullRequest extends PullRequest {
  readonly branch: string;
  readonly title: string;
  readonly body?: string;
  readonly merges: number;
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
}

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
    this.change(({ gates }) => ({ gates: { ...gates, [gateKey({ sha, branch })]: { sha, status, complete: true, problems } } }));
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
