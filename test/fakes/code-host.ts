import {
  HeadChangedError,
  MainMovedError,
  UpdateConflictError,
  type CheckRun,
  type CodeHost,
  type PullRequest,
  type PullRequestComment,
} from "../../src/adapters/types.js";
import type { Clock } from "../../src/util/clock.js";
import type { FakePullRequest, FakeWorld } from "./world.js";

/** The account of the crew's token, unless the world names another. */
export const FAKE_LOGIN = "crew-bot";

const publicPart = ({ number, status, headSha, createdAt }: FakePullRequest): PullRequest => ({ number, status, headSha, createdAt });

/** The job key of an attempt branch, `nightcrew/<key>/attempt-<n>`, or an empty key for another branch. */
export function keyOfBranch(branch: string): string {
  const match = /^nightcrew\/(.+)\/attempt-\d+$/u.exec(branch);
  return match?.[1] ?? "";
}

export class FakeCodeHost implements CodeHost {
  /** The clock stands for GitHub's: it stamps when a pull request opens and when an update makes a commit. */
  constructor(
    private readonly world: FakeWorld,
    private readonly clock: Clock,
  ) {}

  async mainHead(): Promise<string> {
    return this.world.state.mainSha;
  }

  async branchHead(branch: string): Promise<string | undefined> {
    return this.world.state.branches[branch]?.sha;
  }

  async push({ branch, sha }: { readonly branch: string; readonly sha: string }): Promise<void> {
    const current = this.world.state.branches[branch];
    if (current !== undefined && current.sha !== sha) throw new Error("The branch has another commit. A push never forces.");
    this.world.files(sha);
    this.world.change(({ branches }) => ({ branches: { ...branches, [branch]: { sha, pushes: (current?.pushes ?? 0) + 1 } } }));
    // A push that changes nothing starts no analysis.
    if (current === undefined) this.world.analysePush(branch, sha);
  }

  async findPullRequest(branch: string): Promise<PullRequest | undefined> {
    const found = this.world.state.pullRequests.find((item) => item.branch === branch);
    return found === undefined ? undefined : publicPart(found);
  }

  async openPullRequest({ branch, title, body }: { readonly branch: string; readonly title: string; readonly body: string }): Promise<PullRequest> {
    const { branches, pullRequests } = this.world.state;
    const head = branches[branch];
    if (head === undefined) throw new Error("The branch does not exist.");
    const createdAt = this.clock.now().toISOString();
    const opened: FakePullRequest = { number: pullRequests.length + 1, status: "open", headSha: head.sha, createdAt, branch, title, body, merges: 0 };
    this.world.change(() => ({ pullRequests: [...pullRequests, opened] }));
    this.world.stamp(head.sha, createdAt, false);
    const issue = branch.slice("nightcrew/".length, branch.indexOf("."));
    if (this.world.state.scripts[issue]?.mainMovesWhenOpened === true) {
      this.world.commitOnMain((files) => ({ ...files, "elsewhere.py": `# changed by somebody else after ${branch}\n` }));
    }
    return publicPart(opened);
  }

  async pullRequest(number: number): Promise<PullRequest> {
    return publicPart(this.find(number));
  }

  async deleteBranch(branch: string): Promise<void> {
    this.world.count("delete_branch", branch);
    this.world.change(({ branches }) => ({ branches: Object.fromEntries(Object.entries(branches).filter(([name]) => name !== branch)) }));
  }

  /** A head that already holds main moves main to it. Otherwise GitHub makes a merge commit of main and the head. */
  async merge({ number, expectedHeadSha }: { readonly number: number; readonly expectedHeadSha: string }): Promise<void> {
    this.world.count("merge", `${number} ${expectedHeadSha}`);
    const found = this.find(number);
    if (found.headSha !== expectedHeadSha) throw new HeadChangedError(`the pull request head is ${found.headSha}`);
    if (found.status !== "open") throw new Error("The pull request is not open.");
    const { mainSha, requireUpToDate } = this.world.state;
    const upToDate = this.world.isAncestor(mainSha, found.headSha);
    if (requireUpToDate === true && !upToDate) throw new MainMovedError("the branch is not up to date with main");
    let merged = found.headSha;
    if (!upToDate) {
      const files = this.world.mergeFiles(mainSha, found.headSha);
      if (files === undefined) throw new Error("The pull request has a conflict with main.");
      merged = this.world.addCommit(files, [mainSha, found.headSha]);
    }
    const key = keyOfBranch(found.branch);
    this.world.change(({ pullRequests, issues }) => ({
      pullRequests: pullRequests.map((item) => (item.number === number ? { ...item, status: "merged", merges: item.merges + 1, mergeSha: merged } : item)),
      issues: issues.filter(({ issueKey }) => !key.startsWith(`${issueKey}.`)),
      mainSha: merged,
    }));
    this.world.analyseMain(merged);
  }

  async mergeCommit(number: number): Promise<string | undefined> {
    const found = this.find(number);
    return found.status === "merged" ? (found.mergeSha ?? found.headSha) : undefined;
  }

  async checkRuns(sha: string): Promise<readonly CheckRun[]> {
    return this.world.checkRuns(sha);
  }

  /** GitHub's update of a pull request branch: a merge of main into it, never a rebase or a force. */
  async updateBranch({ number, expectedHeadSha }: { readonly number: number; readonly expectedHeadSha: string }): Promise<void> {
    this.world.count("update_branch", `${number} ${expectedHeadSha}`);
    const found = this.find(number);
    if (found.status !== "open") throw new Error("The pull request is not open.");
    if (found.headSha !== expectedHeadSha) throw new HeadChangedError(`the pull request head is ${found.headSha}`);
    const { mainSha } = this.world.state;
    if (this.world.isAncestor(mainSha, found.headSha)) throw new Error("There are no new commits on the base branch.");
    const files = this.world.mergeFiles(found.headSha, mainSha);
    if (files === undefined) throw new UpdateConflictError("main cannot be merged without a conflict");
    const sha = this.world.addCommit(files, [found.headSha, mainSha]);
    this.world.stamp(sha, this.clock.now().toISOString(), true);
    this.world.change(({ pullRequests, branches }) => ({
      pullRequests: pullRequests.map((item) => (item.number === number ? { ...item, headSha: sha } : item)),
      branches: { ...branches, [found.branch]: { sha, pushes: branches[found.branch]?.pushes ?? 0 } },
    }));
    this.world.analyseUpdate(found.branch, sha);
  }

  async pullRequestComments(number: number): Promise<readonly PullRequestComment[]> {
    this.find(number);
    return this.world.state.comments?.[String(number)] ?? [];
  }

  async ownLogin(): Promise<string> {
    if (this.world.state.loginFails === true) throw new Error("GET /user answered 503: Service Unavailable");
    return this.world.state.login ?? FAKE_LOGIN;
  }

  async commentOnPullRequest({ number, body }: { readonly number: number; readonly body: string }): Promise<void> {
    this.world.count("comment", String(number));
    this.find(number);
    if (this.world.state.commentsFail === true) throw new Error("GitHub did not add the comment (500).");
    const author = this.world.state.login ?? FAKE_LOGIN;
    this.world.change(({ comments }) => ({ comments: { ...comments, [String(number)]: [...(comments?.[String(number)] ?? []), { body, author }] } }));
  }

  private find(number: number): FakePullRequest {
    const found = this.world.state.pullRequests.find((item) => item.number === number);
    if (found === undefined) throw new Error(`There is no pull request ${number}.`);
    return found;
  }
}
