import type { GateReading } from "../domain/gate.js";
import type { BaseTestRun } from "../store/base-test-runs.js";
import type { IssueFacts } from "../store/jobs.js";
import type { Clock } from "../util/clock.js";
import type { TirionResult } from "./tirion-result.js";

/** A worktree's `.git` is not the one the crew made, so no git command ran in it. */
export class WorktreeTamperedError extends Error {
  override readonly name = "WorktreeTamperedError";

  constructor(worktree: string, problem: string) {
    super(`the worktree ${worktree} was changed under the crew (${problem}); no git command ran in it`);
  }
}

/**
 * A git command failed for a reason that is neither a refused token nor the network, such as a stale `.lock` file that a
 * killed git left. Waiting cannot fix it, so a job step that meets it parks its job as `git_failed`; the night goes on.
 * `firstLine` is the first line of git's own message, masked and cut.
 */
export class GitError extends Error {
  override readonly name = "GitError";

  constructor(
    readonly command: string,
    readonly exitCode: number,
    readonly firstLine: string,
    detail: string,
  ) {
    super(`${command} ended with exit code ${exitCode}: ${detail}`);
  }
}

export interface AttemptCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** The most bytes of stdout, and of stderr, that are kept: the head and the tail, with a marker between. */
  readonly maxOutputBytes?: number;
}

export interface CommandOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the command was stopped because its time ran out. */
  readonly timedOut?: boolean;
}

/** Adapters start every outside command through `run`, so that it can be found again after a crash. */
export interface AttemptContext {
  readonly jobKey: string;
  readonly attemptId: string;
  readonly worktree: string;
  readonly signal: AbortSignal;
  readonly run: (command: AttemptCommand) => Promise<CommandOutcome>;
}

export type FoundIssue = Omit<IssueFacts, "fileHash">;

/** The open issues of one SonarQube analysis, and the commit that analysis looked at. */
export interface AnalysedIssues {
  readonly commit: string;
  readonly issues: readonly FoundIssue[];
  /** Open issues that were left out because they have no line, such as file-level issues. */
  readonly skipped: number;
}

export interface IssueSource {
  openIssues(): Promise<AnalysedIssues>;
  isOpen(issueKey: string): Promise<boolean>;
}

/** A commit on a branch. Without a branch it is main. */
export interface GateTarget {
  readonly sha: string;
  readonly branch?: string;
}

/** An open issue SonarQube found new on a branch. A file-level issue has no line. */
export interface NewIssue {
  readonly rule: string;
  readonly line?: number;
  readonly message: string;
}

/** The analysis runs in the fork's CI after a push, so the gate is only read, never started. */
export interface QualityGate {
  /** Complete only when the newest analysis of the branch is of exactly this commit. */
  read(target: GateTarget): Promise<GateReading | undefined>;
  /**
   * The gate of main's newest analysis, whatever commit it looked at. Complete only when no newer analysis landed
   * while it was read. Undefined when main has no analysis.
   */
  mainGate(): Promise<GateReading | undefined>;
  /** One cheap read with no side effect and no retry, to learn whether SonarQube answers. Without it, it counts as answering. */
  ping?(): Promise<void>;
  /** For the before and after numbers in the Morning Report. */
  countOpenIssues(): Promise<number>;
  /**
   * The open issues that are new on a crew branch in one file, every page of them. A crew branch is a short branch,
   * so SonarQube lists only the issues new on it, never the file's older ones.
   */
  newIssues(branch: string, file: string): Promise<readonly NewIssue[]>;
}

export interface PullRequest {
  readonly number: number;
  readonly status: "open" | "merged" | "closed";
  readonly headSha: string;
  /** When GitHub opened it, by GitHub's clock, as an ISO time. */
  readonly createdAt: string;
}

/** `merge` throws this, and merges nothing, when the pull request head is not the expected commit. */
export class HeadChangedError extends Error {
  override readonly name = "HeadChangedError";
}

/** `merge` throws this when GitHub says the branch is not up to date with main. Nothing is merged. */
export class MainMovedError extends Error {
  override readonly name = "MainMovedError";
}

/** `updateBranch` throws this when main cannot be merged into the branch without a conflict. Nothing changes. */
export class UpdateConflictError extends Error {
  override readonly name = "UpdateConflictError";
}

/** One check run on a commit, as GitHub lists it. `conclusion` is null until the run has completed. */
export interface CheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  /** The slug of the GitHub App that made the run. Two apps can name a check the same. */
  readonly app: string;
  /** When the run started, by GitHub's clock, as an ISO time. */
  readonly createdAt: string;
}

/** One comment on a pull request's conversation. Anyone can write one on a public fork. */
export interface PullRequestComment {
  readonly body: string;
  /** The author's login, as GitHub names it. */
  readonly author: string;
}

export interface CodeHost {
  mainHead(): Promise<string>;
  branchHead(branch: string): Promise<string | undefined>;
  /** Never forces: a branch that already has another commit is an error. Git runs through `context.run`. */
  push(request: { readonly context: AttemptContext; readonly branch: string; readonly sha: string }): Promise<void>;
  findPullRequest(branch: string): Promise<PullRequest | undefined>;
  openPullRequest(request: { readonly branch: string; readonly title: string; readonly body: string }): Promise<PullRequest>;
  pullRequest(number: number): Promise<PullRequest>;
  /** Deletes one of the crew's own branches from the fork. A branch that is already gone is no error. */
  deleteBranch(branch: string): Promise<void>;
  merge(request: { readonly number: number; readonly expectedHeadSha: string }): Promise<void>;
  /** The merge commit of a merged pull request, or undefined while it is not merged. */
  mergeCommit(number: number): Promise<string | undefined>;
  /** Every check run on a commit, whatever its state. */
  checkRuns(sha: string): Promise<readonly CheckRun[]>;
  /**
   * Merges main into the pull request's branch, only while its head is `expectedHeadSha`. Never rebases and never
   * forces. GitHub may take a moment: the new head shows on the pull request afterwards.
   */
  updateBranch(request: { readonly number: number; readonly expectedHeadSha: string }): Promise<void>;
  /** Every comment on the pull request's conversation, oldest first, with the login of its author. */
  pullRequestComments(number: number): Promise<readonly PullRequestComment[]>;
  /** The login of the account the token belongs to. Read once, then the same for the whole run. */
  ownLogin(): Promise<string>;
  /** Adds one comment to the pull request's conversation. */
  commentOnPullRequest(request: { readonly number: number; readonly body: string }): Promise<void>;
  /** One cheap read with no side effect and no retry, to learn whether GitHub answers. Without it, it counts as answering. */
  ping?(): Promise<void>;
}

export interface Builder {
  fix(context: AttemptContext, brief: string): Promise<TirionResult>;
}

/** The change the checks look at: the commit it starts from, and the files it changed. */
export interface CheckedChange {
  readonly baseSha: string;
  readonly files: readonly string[];
}

export interface SuiteResult {
  readonly passed: boolean;
  /** The check that failed, or the last one that ran when all passed. */
  readonly check: string;
  /** The failed check's output, masked and cut short. Empty when all passed. */
  readonly output: string;
  /** The checks that ran, in order. After a failure, the failed check is the last. */
  readonly checks: readonly string[];
  /** How long each of `checks` took, in whole milliseconds, in the same order. */
  readonly checkMs: readonly number[];
}

export interface TestSuite {
  run(context: AttemptContext, change: CheckedChange): Promise<SuiteResult>;
}

/**
 * The base's own tests, run against the base and against the changed library. `held`: none that passed on the base
 * fails on the change, and they ran changed lines. `broken`: one that passed on the base fails on the change.
 * `not_covered`: none fails, but they ran no changed line, or no library code changed. `not_run`: no verdict could be
 * reached. Only `held` is a behaviour proof.
 */
export const BEHAVIOUR_VERDICTS = ["held", "broken", "not_covered", "not_run"] as const;

export type BehaviourVerdict = (typeof BEHAVIOUR_VERDICTS)[number];

export interface BehaviourOutcome {
  readonly verdict: BehaviourVerdict;
  /** In the crew's own words, with counts and at most 5 filtered test ids. Never test output. */
  readonly notes: string;
  /** With `broken` only: the test ids that passed on the base and fail on the change, at most 5, filtered. */
  readonly failedTests?: readonly string[];
  /** With `not_covered` only: true when the change touched no library code at all. */
  readonly noLibraryChange?: boolean;
}

/** The base's tests on the base commit, kept for the night by base commit, so later attempts on it reuse them. */
export interface BaseRunMemory {
  find(baseSha: string): Omit<BaseTestRun, "at"> | undefined;
  save(run: Omit<BaseTestRun, "at">): void;
}

export interface BehaviourCheck {
  compare(
    context: AttemptContext,
    commits: { readonly baseSha: string; readonly candidateSha: string },
    memory?: BaseRunMemory,
  ): Promise<BehaviourOutcome>;
}

export interface Reviewer {
  /** Together with the commit, these decide whether a stored verdict may be used again. */
  readonly model: string;
  readonly promptVersion: string;
  /**
   * Approved only for exit 0, an answer that matches the schema and APPROVE. Anything else is never approval.
   * A Tirion setup error throws `FatalError`; a permission Tirion denied is `permission_denied`. `tokens` is the count the run reported and `usdMicros` its cost estimate;
   * missing or null means none.
   */
  review(context: AttemptContext, commits: { readonly baseSha: string; readonly candidateSha: string }): Promise<ReviewOutcome>;
}

export interface ReviewOutcome {
  /**
   * `undecided`: NEEDS_DISCUSSION, or no usable answer at all. `permission_denied`: Tirion denied a permission.
   * `model_unavailable`: the run failed before the model answered any request.
   */
  readonly outcome: "approved" | "refused" | "undecided" | "permission_denied" | "model_unavailable";
  /**
   * The model's own reasons from an answer that matched the schema, or the denied asks of `permission_denied`. They go
   * to the attempt's findings only, never to a note, the log or Slack.
   */
  readonly reasons: readonly string[];
  /** Why, in words the crew built alone; safe for a note, the log and Slack. */
  readonly cause: string;
  readonly tokens?: number | null;
  readonly usdMicros?: number | null;
  /** Only with `model_unavailable`: the masked, cut message of Tirion's `failed` event, for the run log only. */
  readonly failedMessage?: string;
}

export interface WorktreeState {
  readonly headSha: string;
  /** Covers every file, committed or not. */
  readonly contentHash: string;
}

export interface WorktreeDiff {
  readonly files: readonly string[];
  readonly patch: string;
}

export interface Worktrees {
  /** Fetches the fork's main, and returns its head. The clone then has that commit. */
  fetchMain(): Promise<string>;
  /** The sha256 of a file on main, or undefined when main does not have it. Each call fetches main first. */
  mainFileHash(file: string): Promise<string | undefined>;
  /** The sha256 of a file at a commit, or undefined when that commit does not have it. */
  fileHash(file: string, sha: string): Promise<string | undefined>;
  create(worktree: string, baseSha: string): Promise<void>;
  remove(worktree: string): Promise<void>;
  inspect(worktree: string): Promise<WorktreeState | undefined>;
  diff(worktree: string, baseSha: string): Promise<WorktreeDiff>;
  commit(worktree: string, message: string): Promise<string>;
  /** Fetches a crew branch from the fork, and returns its head. */
  fetchBranch(branch: string): Promise<string>;
  /** The parents of a commit the clone has, in order. */
  parents(sha: string): Promise<readonly string[]>;
  /** The committer date of a commit the clone has, as an ISO time. For a commit GitHub made, it is GitHub's clock. */
  committedAt(sha: string): Promise<string>;
}

export interface CrewAdapters {
  readonly issues: IssueSource;
  readonly gate: QualityGate;
  readonly codeHost: CodeHost;
  readonly builder: Builder;
  readonly tests: TestSuite;
  readonly behaviour: BehaviourCheck;
  readonly reviewer: Reviewer;
  readonly worktrees: Worktrees;
  readonly clock: Clock;
  /** Optional add-on. Its state is recorded and never blocks a run. */
  readonly vortexReady?: () => Promise<boolean>;
  /** Asks whether the model can be reached. Without it, the model always counts as reachable. */
  readonly model?: ModelProbe;
  /** The model the Planner ranks a round with. Without it, every round is ranked by the rules alone. */
  readonly planner?: ModelAsk;
}

/** What one question to a model gave back. */
export interface ModelAnswer {
  /** True only when the run ended well and its final text can be read. */
  readonly answered: boolean;
  /** The model's final text. It is data: it never reaches a note, the log or Slack. Empty when not answered. */
  readonly text: string;
  /** Why it was not answered, in words the crew built alone. Safe for the log and Slack. */
  readonly cause: string;
  readonly tokens: number | null;
  readonly usdMicros: number | null;
}

/** One question to a model with no tools and no files, such as the Planner's ranking. */
export interface ModelAsk {
  /** As `profile/model`, for the log. */
  readonly model: string;
  readonly promptVersion: string;
  /** It never throws: a run that cannot start is an answer that was not answered. */
  ask(prompt: string, signal: AbortSignal): Promise<ModelAnswer>;
}

/** What one probe of the model found. */
export interface ModelProbeAnswer {
  readonly reachable: boolean;
  /** Why, in words the crew built alone: the exit code and the classification. Safe for the log and Slack. */
  readonly detail: string;
  /** The masked, cut message of Tirion's `failed` event, for the run log only. */
  readonly failed?: string;
}

export interface ModelProbe {
  /** One probe, at most one model request. It never throws: a probe that cannot run is an unreachable model. */
  probe(signal: AbortSignal): Promise<ModelProbeAnswer>;
}
