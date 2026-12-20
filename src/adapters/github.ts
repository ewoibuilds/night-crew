import { isAbsolute } from "node:path";
import type { Mask } from "../runlog/mask.js";
import type { Clock } from "../util/clock.js";
import { limitText } from "../util/limit-text.js";
import { CredentialError, NoAnswerError } from "./ask.js";
import { arrayOf, HttpClient, isCount, isObject, isString, type HttpLimited, type HttpRetry } from "./http.js";
import {
  GitError,
  HeadChangedError,
  MainMovedError,
  UpdateConflictError,
  type AttemptContext,
  type CheckRun,
  type CodeHost,
  type PullRequest,
  type PullRequestComment,
} from "./types.js";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_GIT = "https://github.com";
/** Exists only in the environment of one git process: a push, or the probe's receive-pack check. */
export const GIT_TOKEN_VARIABLE = "NIGHTCREW_GIT_TOKEN";
const TOKEN_SETTING = "NIGHTCREW_GITHUB_TOKEN";
const PUSH_TIMEOUT_MS = 5 * 60_000;
const CHECK_RUNS_PAGE = 100;
/** More check runs than this on one commit is no answer. */
const MAX_CHECK_RUN_PAGES = 10;
const MAX_TEXT_CHARACTERS = 3_990;
const COMMENTS_PAGE = 100;
/** More comments than this on one pull request is no answer. */
const MAX_COMMENT_PAGES = 10;
const SHA = /^[0-9a-f]{40}$/u;
/** git's own client messages for a 401 or 403, read with LC_ALL=C. */
const GIT_REFUSED = /The requested URL returned error: (40[13])|Authentication failed|Invalid username or (?:password|token)/u;
/**
 * git's own client messages, read with LC_ALL=C, when the remote gave no answer at all: the name did not resolve, the
 * connection failed, timed out or broke off, or the server answered 5xx or 429.
 */
const GIT_UNREACHABLE =
  /Could not resolve host|Failed to connect to|Connection timed out|Connection refused|Connection reset|Operation timed out|early EOF|RPC failed|the remote end hung up unexpectedly|unexpected disconnect|Empty reply from server|The requested URL returned error: (?:5\d\d|429)|gnutls_handshake\(\) failed|SSL_connect|SSL_read|TLS connection was non-properly terminated|Recv failure|Send failure|HTTP\/2 stream \d+ was not closed cleanly/u;
const GIT_LINE_CHARS = 200;

export interface GitRemote {
  /** `owner/name` of the fork. */
  readonly repo: string;
  readonly gitOrigin?: string;
  /** Tests only: lets git speak plain http to a fake on 127.0.0.1. */
  readonly allowPlainHttp?: boolean;
}

export interface GitHubSettings extends GitRemote {
  /** NIGHTCREW_GITHUB_TOKEN: a classic token with the `repo` scope only. */
  readonly token: string;
  /** NIGHTCREW_MAIN_BRANCH. A setting, never read from GitHub. */
  readonly mainBranch: string;
  /** NIGHTCREW_GIT: the absolute path of the git program. Git is never looked up through PATH. */
  readonly git: string;
  readonly apiOrigin?: string;
}

export interface GitHubOptions {
  readonly settings: GitHubSettings;
  readonly clock: Pick<Clock, "now" | "sleep">;
  readonly signal: AbortSignal;
  readonly mask: Mask;
  readonly timeoutMs?: number;
  /** One call per retry of a read, for its log line. */
  readonly onRetry?: (retry: HttpRetry) => void;
  /** One call per wait for a rate limit, for its log line. */
  readonly onLimited?: (limited: HttpLimited) => void;
}

export interface GitInvocation {
  readonly url: string;
  /** `-c` pairs that go before the git command. They name the token's variable, never its value. */
  readonly config: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** Answers only `get`, with the token from the git process's own environment. */
const TOKEN_REFERENCE = ["$", "{", GIT_TOKEN_VARIABLE, "}"].join("");
const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=${TOKEN_REFERENCE}"; }; f`;

/**
 * The one way the crew runs git against the fork, for the push and for the probe. No hook of the repository runs,
 * no other credential helper is asked, no redirect is followed, and only https (or http in tests) is spoken.
 */
export function gitRemoteInvocation(remote: GitRemote, token: string): GitInvocation {
  const origin = remote.gitOrigin ?? GITHUB_GIT;
  const settings = [
    "core.hooksPath=/dev/null",
    "credential.helper=",
    `credential.helper=${CREDENTIAL_HELPER}`,
    "credential.interactive=never",
    "http.followRedirects=false",
    "protocol.allow=never",
    "protocol.https.allow=always",
    ...(remote.allowPlainHttp === true ? ["protocol.http.allow=always"] : []),
  ];
  return {
    url: `${origin}/${remote.repo}.git`,
    config: settings.flatMap((setting) => ["-c", setting]),
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      [GIT_TOKEN_VARIABLE]: token,
    },
  };
}

/** A failed git command whose own message says the server refused the token. */
export function gitRefusal(remote: GitRemote, stderr: string, command: string): CredentialError | undefined {
  const match = GIT_REFUSED.exec(stderr);
  if (match === null) return undefined;
  const host = new URL(remote.gitOrigin ?? GITHUB_GIT).host;
  return new CredentialError({ variable: TOKEN_SETTING, host, method: command, path: `/${remote.repo}.git`, status: match[1] ?? "refused" });
}

/** The first line of git's message that says something, masked and cut. */
export function gitFirstLine(stderr: string, mask: Mask): string {
  const line = mask(stderr)
    .split("\n")
    .map((text) => text.trim())
    .find((text) => text !== "");
  return line === undefined ? "git wrote no message" : limitText(line, GIT_LINE_CHARS);
}

/** A failed git command, as git and the run tell it. `timedOut` is true when the crew stopped git because its time ran out. */
export interface GitFailure {
  readonly command: string;
  readonly exitCode: number;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

/**
 * What a failed git command against the fork means. A refused token is a `CredentialError`, as before. No answer at all
 * (the network, a 5xx or a 429, or a git the crew stopped because its time ran out) is a GitHub `NoAnswerError` that
 * names GitHub as out, so the outage path waits for it. Anything else is a `GitError`.
 */
export function gitFailure(remote: GitRemote, { command, exitCode, stderr, timedOut = false }: GitFailure, mask: Mask): Error {
  const refused = gitRefusal(remote, stderr, command);
  if (refused !== undefined) return refused;
  const line = gitFirstLine(stderr, mask);
  if (timedOut || GIT_UNREACHABLE.test(stderr)) {
    const why = timedOut ? `${command} took too long and was stopped` : `${command} ended with exit code ${exitCode}: ${line}`;
    return new NoAnswerError(`the fork's git remote (${command})`, "unexplained", new Error(why), "GitHub");
  }
  return new GitError(command, exitCode, line, limitText(mask(stderr).trim(), 512));
}

/** Text from SonarQube goes into titles and bodies: nobody is mentioned, nothing is linked, and nothing secret goes out. */
export function safeText(text: string, mask: Mask): string {
  const escaped = mask(text).replaceAll("@", "\uFF20").replaceAll("#", "\uFF03").replaceAll("`", "'");
  const characters = [...escaped];
  return characters.length <= MAX_TEXT_CHARACTERS ? escaped : `${characters.slice(0, MAX_TEXT_CHARACTERS).join("")} [cut]`;
}

interface GitHubPull {
  readonly number: number;
  readonly state: string;
  readonly merged_at: string | null;
  readonly head: { readonly sha: string; readonly ref: string };
  readonly merge_commit_sha?: string | null;
  readonly created_at: string;
}

/** A check run as GitHub lists it. A run may carry `created_at`; every run has `started_at`. */
interface GitHubCheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly app: { readonly slug: string };
  readonly started_at?: string | null;
  readonly created_at?: string | null;
}

const isTime = (value: unknown): value is string => isString(value) && !Number.isNaN(Date.parse(value));

const isSha = (value: unknown): value is string => isString(value) && SHA.test(value);

const isRef = (value: unknown): value is { ref: string; object: { sha: string } } =>
  isObject(value) && isString(value["ref"]) && isObject(value["object"]) && isSha(value["object"]["sha"]);

const isPull = (value: unknown): value is GitHubPull =>
  isObject(value) &&
  isCount(value["number"]) &&
  (value["state"] === "open" || value["state"] === "closed") &&
  (value["merged_at"] === null || isString(value["merged_at"])) &&
  isObject(value["head"]) &&
  isSha(value["head"]["sha"]) &&
  isString(value["head"]["ref"]) &&
  isTime(value["created_at"]);

const isMerged = (value: unknown): value is { merged: boolean } => isObject(value) && typeof value["merged"] === "boolean";

/** The account behind a token, from `GET /user`, or the author of a comment. */
export const isGitHubUser = (value: unknown): value is { login: string } => isObject(value) && isString(value["login"]) && value["login"] !== "";

const isComment = (value: unknown): value is { body: string; user: { login: string } } =>
  isObject(value) && isString(value["body"]) && isGitHubUser(value["user"]);

const pullNumber = (number: number): number => {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("A pull request number is a whole number from 1.");
  return number;
};

const isCheckRun = (value: unknown): value is GitHubCheckRun =>
  isObject(value) &&
  isString(value["name"]) &&
  isString(value["status"]) &&
  (value["conclusion"] === null || isString(value["conclusion"])) &&
  isObject(value["app"]) &&
  isString(value["app"]["slug"]) &&
  value["app"]["slug"] !== "" &&
  (isTime(value["created_at"]) || ((value["created_at"] === undefined || value["created_at"] === null) && isTime(value["started_at"])));

const isCheckRunPage = (value: unknown): value is { total_count: number; check_runs: GitHubCheckRun[] } =>
  isObject(value) && isCount(value["total_count"]) && arrayOf(isCheckRun)(value["check_runs"]);

/** `created_at` when the run has one, else `started_at`. The page guard made sure one of them is a time. */
const toCheckRun = ({ name, status, conclusion, app, started_at: startedAt, created_at: createdAt }: GitHubCheckRun): CheckRun => ({
  name,
  status,
  conclusion,
  app: app.slug,
  createdAt: createdAt ?? startedAt ?? "",
});

const toPullRequest = ({ number, state, merged_at: mergedAt, head, created_at: createdAt }: GitHubPull): PullRequest => ({
  number,
  status: mergedAt !== null ? "merged" : state === "open" ? "open" : "closed",
  headSha: head.sha,
  createdAt,
});

const refPath = (branch: string): string => branch.split("/").map(encodeURIComponent).join("/");

/** The fork on GitHub: REST for refs, pull requests and merges, and git for the push. */
export class GitHub implements CodeHost {
  readonly http: HttpClient;
  private readonly repoPath: string;
  /** Kept once read: the token, and so its account, stays the same for the run. A failed read is asked again. */
  private login: string | undefined;

  constructor(private readonly options: GitHubOptions) {
    const { settings, clock, signal, mask, timeoutMs, onRetry, onLimited } = options;
    const custom = (settings.apiOrigin ?? GITHUB_API) !== GITHUB_API || (settings.gitOrigin ?? GITHUB_GIT) !== GITHUB_GIT;
    const local = [settings.apiOrigin, settings.gitOrigin].every((origin) => origin === undefined || /^http:\/\/127\.0\.0\.1:\d+$/u.test(origin));
    if (custom && !(settings.allowPlainHttp === true && local)) throw new Error("GitHub is only reached at api.github.com and github.com.");
    if (!/^[\w.-]+\/[\w.-]+$/u.test(settings.repo)) throw new Error("The GitHub repository must be owner/name.");
    if (!isAbsolute(settings.git)) throw new Error("git is only run by its absolute path (NIGHTCREW_GIT).");
    this.repoPath = `/repos/${settings.repo}`;
    this.http = new HttpClient({
      origin: settings.apiOrigin ?? GITHUB_API,
      service: "GitHub",
      credential: { variable: TOKEN_SETTING, token: settings.token },
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      clock,
      signal,
      mask,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(onRetry === undefined ? {} : { onRetry }),
      ...(onLimited === undefined ? {} : { onLimited }),
    });
  }

  /** One read of the repository, with no retry: the probe while GitHub is out. */
  async ping(): Promise<void> {
    await this.http.request({ path: this.repoPath, retry: false });
  }

  private get owner(): string {
    return this.options.settings.repo.split("/", 1)[0] ?? "";
  }

  async mainHead(): Promise<string> {
    const head = await this.branchHead(this.options.settings.mainBranch);
    if (head === undefined) throw this.http.noAnswer(`the main branch ${this.options.settings.mainBranch} was not found`);
    return head;
  }

  async branchHead(branch: string): Promise<string | undefined> {
    const found = await this.http.getJson({ path: `${this.repoPath}/git/ref/heads/${refPath(branch)}`, accept: [404] }, isRef, "a branch");
    if (found === undefined) return undefined;
    if (found.ref !== `refs/heads/${branch}`) throw this.http.noAnswer(`the branch ${branch} answered as ${found.ref}`);
    return found.object.sha;
  }

  /** Never forces. A branch that holds another commit is refused before git runs. */
  async push({ context, branch, sha }: { readonly context: AttemptContext; readonly branch: string; readonly sha: string }): Promise<void> {
    if (!isSha(sha)) throw new Error("Only a full commit sha is pushed.");
    if (!branch.startsWith("nightcrew/") || /[\s+:~^?*[\\]|\.\.|@\{/u.test(branch)) throw new Error("The crew pushes only its own branch names.");
    const head = await this.branchHead(branch);
    if (head === sha) return;
    if (head !== undefined) throw new Error(`The branch ${branch} holds ${head}. A push never replaces another commit.`);
    const { settings } = this.options;
    const { url, config, env } = gitRemoteInvocation(settings, settings.token);
    const outcome = await context.run({
      command: settings.git,
      args: [...config, "-c", `nightcrew.attempt=${context.attemptId}`, "push", "--porcelain", url, `${sha}:refs/heads/${branch}`],
      env,
      timeoutMs: PUSH_TIMEOUT_MS,
    });
    if (outcome.exitCode === 0) return;
    const { exitCode, stderr, timedOut } = outcome;
    throw gitFailure(settings, { command: "git push", exitCode, stderr, ...(timedOut === undefined ? {} : { timedOut }) }, (text) => this.http.mask(text));
  }

  async findPullRequest(branch: string): Promise<PullRequest | undefined> {
    const found = await this.http.getJson(
      { path: `${this.repoPath}/pulls`, query: { head: `${this.owner}:${branch}`, state: "all", per_page: 2 } },
      arrayOf(isPull),
      "the pull requests of a branch",
    );
    const matching = (found ?? []).filter(({ head }) => head.ref === branch);
    if ((found ?? []).length !== matching.length) throw this.http.noAnswer(`the search for ${branch} found another branch`);
    if (matching.length > 1) throw this.http.noAnswer(`the branch ${branch} has more than one pull request`);
    const [pull] = matching;
    return pull === undefined ? undefined : toPullRequest(pull);
  }

  async openPullRequest({ branch, title, body }: { readonly branch: string; readonly title: string; readonly body: string }): Promise<PullRequest> {
    const { mask, settings } = this.options;
    const answer = await this.http.request({
      method: "POST",
      path: `${this.repoPath}/pulls`,
      json: { title: safeText(title, mask), body: safeText(body, mask), head: branch, base: settings.mainBranch, maintainer_can_modify: false },
      accept: [422],
    });
    if (answer.status !== 422) return toPullRequest(this.http.parse(answer, isPull, "the new pull request"));
    // Usually one already exists. Only what GitHub shows afterwards counts.
    const existing = await this.findPullRequest(branch);
    if (existing === undefined) throw this.http.noAnswer(`the pull request of ${branch} was refused (422)`);
    return existing;
  }

  async pullRequest(number: number): Promise<PullRequest> {
    const found = await this.http.getJson({ path: `${this.repoPath}/pulls/${number}` }, isPull, "a pull request");
    if (found === undefined) throw this.http.noAnswer(`pull request ${number} was not found`);
    return toPullRequest(found);
  }

  /** Only a crew branch is ever deleted. 404 and 422 mean the reference is already gone. */
  async deleteBranch(branch: string): Promise<void> {
    if (!branch.startsWith("nightcrew/")) throw new Error("The crew deletes only its own branches.");
    await this.http.request({ method: "DELETE", path: `${this.repoPath}/git/refs/heads/${refPath(branch)}`, accept: [404, 422] });
  }

  /** Merges only when the head is still the expected commit. Main is read afterwards, never assumed. */
  async merge({ number, expectedHeadSha }: { readonly number: number; readonly expectedHeadSha: string }): Promise<void> {
    const answer = await this.http.request({
      method: "PUT",
      path: `${this.repoPath}/pulls/${number}/merge`,
      json: { sha: expectedHeadSha, merge_method: "merge" },
      accept: [405, 409, 422],
    });
    if (answer.status === 409 || (answer.status === 422 && /head|sha/iu.test(answer.text))) {
      throw new HeadChangedError(`GitHub refused to merge pull request ${number}, because its head is not ${expectedHeadSha}`);
    }
    if (answer.status === 405 && /up.to.date|out.of.date/iu.test(answer.text)) {
      throw new MainMovedError(`GitHub refused to merge pull request ${number}, because its branch is not up to date with main`);
    }
    if (answer.status !== 200) throw new Error(`GitHub did not merge pull request ${number} (${answer.status}).`);
    if (!this.http.parse(answer, isMerged, "the merge").merged) throw new Error(`GitHub did not merge pull request ${number}.`);
  }

  /** Read only once GitHub says the pull request is merged: before that, the field names a test merge. */
  async mergeCommit(number: number): Promise<string | undefined> {
    const found = await this.http.getJson({ path: `${this.repoPath}/pulls/${number}` }, isPull, "a pull request");
    if (found === undefined) throw this.http.noAnswer(`pull request ${number} was not found`);
    if (found.merged_at === null) return undefined;
    if (!isSha(found.merge_commit_sha)) throw this.http.noAnswer(`merged pull request ${number} names no merge commit`);
    return found.merge_commit_sha;
  }

  async checkRuns(sha: string): Promise<readonly CheckRun[]> {
    if (!isSha(sha)) throw new Error("Only a full commit sha has check runs.");
    const runs: CheckRun[] = [];
    for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page += 1) {
      const found = await this.http.getJson(
        { path: `${this.repoPath}/commits/${sha}/check-runs`, query: { per_page: CHECK_RUNS_PAGE, page } },
        isCheckRunPage,
        "the check runs of a commit",
      );
      if (found === undefined) throw this.http.noAnswer(`the commit ${sha} was not found`);
      runs.push(...found.check_runs.map(toCheckRun));
      if (found.check_runs.length < CHECK_RUNS_PAGE || runs.length >= found.total_count) return runs;
    }
    throw this.http.noAnswer(`the commit ${sha} has more than ${MAX_CHECK_RUN_PAGES * CHECK_RUNS_PAGE} check runs`);
  }

  /** GitHub's "update a pull request branch": a merge of main into the branch, never a rebase and never a force. */
  async updateBranch({ number, expectedHeadSha }: { readonly number: number; readonly expectedHeadSha: string }): Promise<void> {
    if (!isSha(expectedHeadSha)) throw new Error("Only a full commit sha is expected.");
    const answer = await this.http.request({
      method: "PUT",
      path: `${this.repoPath}/pulls/${number}/update-branch`,
      json: { expected_head_sha: expectedHeadSha },
      accept: [202, 409, 422],
    });
    if (answer.status === 202) return;
    if (/conflict/iu.test(answer.text)) throw new UpdateConflictError(`main cannot be merged into pull request ${number} without a conflict`);
    if (answer.status === 409 || (answer.status === 422 && /head|sha/iu.test(answer.text))) {
      throw new HeadChangedError(`GitHub refused to update pull request ${number}, because its head is not ${expectedHeadSha}`);
    }
    throw new Error(`GitHub did not update pull request ${number} (${answer.status}).`);
  }

  /** The conversation of a pull request is its issue's comments, every page of them. */
  async pullRequestComments(number: number): Promise<readonly PullRequestComment[]> {
    const path = `${this.repoPath}/issues/${pullNumber(number)}/comments`;
    const comments: PullRequestComment[] = [];
    for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
      const found = await this.http.getJson({ path, query: { per_page: COMMENTS_PAGE, page } }, arrayOf(isComment), "the comments of a pull request");
      if (found === undefined) throw this.http.noAnswer(`pull request ${number} was not found`);
      comments.push(...found.map(({ body, user }) => ({ body, author: user.login })));
      if (found.length < COMMENTS_PAGE) return comments;
    }
    throw this.http.noAnswer(`pull request ${number} has more than ${MAX_COMMENT_PAGES * COMMENTS_PAGE} comments`);
  }

  /** `GET /user` with the crew's own token: no other token and no other permission. */
  async ownLogin(): Promise<string> {
    if (this.login !== undefined) return this.login;
    const user = await this.http.getJson({ path: "/user" }, isGitHubUser, "the user");
    if (user === undefined) throw this.http.noAnswer("GET /user named no account");
    this.login = user.login;
    return user.login;
  }

  /** One comment on the pull request's conversation, masked and cut short. */
  async commentOnPullRequest({ number, body }: { readonly number: number; readonly body: string }): Promise<void> {
    const text = limitText(this.http.mask(body), MAX_TEXT_CHARACTERS);
    const answer = await this.http.request({ method: "POST", path: `${this.repoPath}/issues/${pullNumber(number)}/comments`, json: { body: text } });
    if (answer.status !== 201) throw new Error(`GitHub did not add the comment to pull request ${number} (${answer.status}).`);
    this.http.parse(answer, isComment, "the new comment");
  }
}
