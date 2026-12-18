import { HeadChangedError, type CodeHost, type PullRequest } from "../../src/adapters/types.js";
import type { FakePullRequest, FakeWorld } from "./world.js";

const publicPart = ({ number, status, headSha }: FakePullRequest): PullRequest => ({ number, status, headSha });

/** The job key in the brackets that end a title, or an empty key when the title does not end with one. */
function keyAtEnd(title: string): string {
  if (!title.endsWith("]")) return "";
  const text = title.slice(0, -1);
  const open = text.indexOf("[", text.lastIndexOf("]") + 1);
  return open === -1 ? "" : text.slice(open + 1);
}

export class FakeCodeHost implements CodeHost {
  constructor(private readonly world: FakeWorld) {}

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
    const opened: FakePullRequest = { number: pullRequests.length + 1, status: "open", headSha: head.sha, branch, title, body, merges: 0 };
    this.world.change(() => ({ pullRequests: [...pullRequests, opened] }));
    return publicPart(opened);
  }

  async pullRequest(number: number): Promise<PullRequest> {
    return publicPart(this.find(number));
  }

  async merge({ number, expectedHeadSha }: { readonly number: number; readonly expectedHeadSha: string }): Promise<void> {
    const found = this.find(number);
    if (found.headSha !== expectedHeadSha) throw new HeadChangedError(`the pull request head is ${found.headSha}`);
    if (found.status !== "open") throw new Error("The pull request is not open.");
    const key = keyAtEnd(found.title);
    this.world.change(({ pullRequests, issues }) => ({
      pullRequests: pullRequests.map((item) => (item.number === number ? { ...item, status: "merged", merges: item.merges + 1 } : item)),
      issues: issues.filter(({ issueKey }) => !key.startsWith(`${issueKey}.`)),
      mainSha: found.headSha,
    }));
  }

  private find(number: number): FakePullRequest {
    const found = this.world.state.pullRequests.find((item) => item.number === number);
    if (found === undefined) throw new Error(`There is no pull request ${number}.`);
    return found;
  }
}
