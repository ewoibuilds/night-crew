import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { HeadChangedError, type CodeHost } from "../../src/adapters/types.js";

export interface CodeHostCase {
  readonly host: CodeHost;
  readonly worktree: string;
  readonly branch: string;
  readonly sha: string;
  /** Another commit that the host also knows. */
  readonly otherSha: string;
}

/** Rules that every CodeHost must keep. The real GitHub adapter has to pass the same tests as the fake. */
export function codeHostContract(name: string, create: (t: TestContext) => Promise<CodeHostCase>): void {
  const open = async (t: TestContext) => {
    const given = await create(t);
    const { host, worktree, branch, sha } = given;
    await host.push({ worktree, branch, sha });
    return { ...given, pullRequest: await host.openPullRequest({ branch, title: "title [key]", body: "" }) };
  };

  test(`${name}: what does not exist is undefined, and not an error`, async (t) => {
    const { host, branch } = await create(t);
    assert.equal(await host.branchHead(branch), undefined);
    assert.equal(await host.findPullRequest(branch), undefined);
  });

  test(`${name}: a push never replaces another commit`, async (t) => {
    const { host, worktree, branch, otherSha } = await open(t);
    const before = await host.branchHead(branch);
    await assert.rejects(host.push({ worktree, branch, sha: otherSha }));
    assert.equal(await host.branchHead(branch), before);
  });

  test(`${name}: an open pull request is found by its branch and shows its head`, async (t) => {
    const { host, branch, sha, pullRequest } = await open(t);
    assert.deepEqual(await host.findPullRequest(branch), pullRequest);
    assert.deepEqual([pullRequest.status, pullRequest.headSha], ["open", sha]);
  });

  test(`${name}: a merge is refused when the head is not the expected commit`, async (t) => {
    const { host, otherSha, pullRequest } = await open(t);
    const main = await host.mainHead();
    await assert.rejects(host.merge({ number: pullRequest.number, expectedHeadSha: otherSha }), HeadChangedError);
    assert.equal((await host.pullRequest(pullRequest.number)).status, "open");
    assert.equal(await host.mainHead(), main);
  });

  test(`${name}: a merged pull request says so and keeps its head`, async (t) => {
    const { host, sha, pullRequest } = await open(t);
    await host.merge({ number: pullRequest.number, expectedHeadSha: sha });
    assert.deepEqual(await host.pullRequest(pullRequest.number), { number: pullRequest.number, status: "merged", headSha: sha });
    await assert.rejects(host.merge({ number: pullRequest.number, expectedHeadSha: sha }));
  });
}
