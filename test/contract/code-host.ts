import assert from "node:assert/strict";
import { HeadChangedError, type AttemptContext, type CodeHost, type PullRequest } from "../../src/adapters/types.js";

export interface CodeHostCase {
  readonly host: CodeHost;
  /** The attempt whose worktree holds both commits. A real host pushes through its `run`. */
  readonly context: AttemptContext;
  readonly branch: string;
  readonly sha: string;
  /** Another commit that the host also knows. */
  readonly otherSha: string;
}

export interface CodeHostRule {
  readonly name: string;
  /** Needs a new case every time, because it changes what the host holds. */
  readonly check: (given: CodeHostCase) => Promise<void>;
}

async function openPullRequest({ host, context, branch, sha }: CodeHostCase): Promise<PullRequest> {
  await host.push({ context, branch, sha });
  return host.openPullRequest({ branch, title: "title [key]", body: "" });
}

/** Rules that every CodeHost must keep. The real GitHub adapter has to pass the same tests as the fake. */
export const CODE_HOST_RULES: readonly CodeHostRule[] = [
  {
    name: "what does not exist is undefined, and not an error",
    check: async ({ host, branch }) => {
      assert.equal(await host.branchHead(branch), undefined);
      assert.equal(await host.findPullRequest(branch), undefined);
    },
  },
  {
    name: "a push never replaces another commit",
    check: async (given) => {
      const { host, context, branch, otherSha } = given;
      await openPullRequest(given);
      const before = await host.branchHead(branch);
      await assert.rejects(host.push({ context, branch, sha: otherSha }));
      assert.equal(await host.branchHead(branch), before);
    },
  },
  {
    name: "an open pull request is found by its branch and shows its head",
    check: async (given) => {
      const { host, branch, sha } = given;
      const pullRequest = await openPullRequest(given);
      assert.deepEqual(await host.findPullRequest(branch), pullRequest);
      assert.deepEqual([pullRequest.status, pullRequest.headSha], ["open", sha]);
    },
  },
  {
    name: "a merge is refused when the head is not the expected commit",
    check: async (given) => {
      const { host, otherSha } = given;
      const pullRequest = await openPullRequest(given);
      const main = await host.mainHead();
      await assert.rejects(host.merge({ number: pullRequest.number, expectedHeadSha: otherSha }), HeadChangedError);
      assert.equal((await host.pullRequest(pullRequest.number)).status, "open");
      assert.equal(await host.mainHead(), main);
    },
  },
  {
    name: "a merged pull request says so and keeps its head",
    check: async (given) => {
      const { host, sha } = given;
      const pullRequest = await openPullRequest(given);
      await host.merge({ number: pullRequest.number, expectedHeadSha: sha });
      assert.deepEqual(await host.pullRequest(pullRequest.number), { number: pullRequest.number, status: "merged", headSha: sha });
      await assert.rejects(host.merge({ number: pullRequest.number, expectedHeadSha: sha }));
    },
  },
];
