import assert from "node:assert/strict";
import {
  HeadChangedError,
  MainMovedError,
  type AttemptContext,
  type CheckRun,
  type CodeHost,
  type PullRequest,
} from "../../src/adapters/types.js";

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

/** What the rules about updates and checks also need from the place behind the host. */
export interface UpdateCase extends CodeHostCase {
  /** Somebody else's commit lands on main, on a file the candidates leave alone. Returns main's new head. */
  readonly moveMain: () => Promise<string>;
  readonly addCheckRun: (sha: string, run: CheckRun) => void;
  readonly requireUpToDate: () => void;
  readonly parentsOf: (sha: string) => Promise<readonly string[]>;
}

export interface UpdateRule {
  readonly name: string;
  readonly check: (given: UpdateCase) => Promise<void>;
}

const byName = (runs: readonly CheckRun[]): CheckRun[] =>
  [...runs].sort((a, b) => a.name.localeCompare(b.name, "en") || a.app.localeCompare(b.app, "en"));

/** The head shows the update only once GitHub has made it, so it is read until it changes. */
async function updatedHead(host: CodeHost, number: number, before: string): Promise<string> {
  for (let tries = 0; tries < 50; tries += 1) {
    const { headSha } = await host.pullRequest(number);
    if (headSha !== before) return headSha;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The head did not change after the update.");
}

/** Rules for the update of a stale branch, the merge commit and the check runs. The branch may end on an update of the candidate. */
export const CODE_HOST_UPDATE_RULES: readonly UpdateRule[] = [
  {
    name: "the check runs of a commit are listed, finished or not, with the app that made them and when they started",
    check: async (given) => {
      const { host, sha, addCheckRun } = given;
      const runs: CheckRun[] = [
        { name: "SonarCloud Code Analysis", status: "in_progress", conclusion: null, app: "sonarqubecloud", createdAt: "2026-12-18T10:00:07Z" },
        { name: "SonarQube", status: "completed", conclusion: "success", app: "github-actions", createdAt: "2026-12-18T10:00:01Z" },
        { name: "SonarQube", status: "queued", conclusion: null, app: "another-app", createdAt: "2026-12-18T10:00:05Z" },
        { name: "tests", status: "completed", conclusion: "success", app: "github-actions", createdAt: "2026-12-18T10:00:02Z" },
      ];
      await openPullRequest(given);
      for (const run of runs) addCheckRun(sha, run);
      assert.deepEqual(byName(await host.checkRuns(sha)), byName(runs));
    },
  },
  {
    name: "a stale branch is updated by a merge of main, and only from its expected head",
    check: async (given) => {
      const { host, branch, sha, otherSha, moveMain, parentsOf } = given;
      const pullRequest = await openPullRequest(given);
      const main = await moveMain();
      await assert.rejects(host.updateBranch({ number: pullRequest.number, expectedHeadSha: otherSha }), HeadChangedError);
      assert.equal((await host.pullRequest(pullRequest.number)).headSha, sha, "a refused update changes nothing");
      await host.updateBranch({ number: pullRequest.number, expectedHeadSha: sha });
      const head = await updatedHead(host, pullRequest.number, sha);
      assert.deepEqual(await parentsOf(head), [sha, main], "a merge of main into the candidate, never a rebase");
      assert.equal(await host.branchHead(branch), head);
      assert.equal(await host.mainHead(), main, "main does not move");
    },
  },
  {
    name: "with up-to-date branches required, a stale branch is refused as main moved, and merges once updated",
    check: async (given) => {
      const { host, sha, moveMain, requireUpToDate } = given;
      requireUpToDate();
      const pullRequest = await openPullRequest(given);
      await moveMain();
      await assert.rejects(host.merge({ number: pullRequest.number, expectedHeadSha: sha }), MainMovedError);
      assert.equal((await host.pullRequest(pullRequest.number)).status, "open");
      await host.updateBranch({ number: pullRequest.number, expectedHeadSha: sha });
      const head = await updatedHead(host, pullRequest.number, sha);
      await host.merge({ number: pullRequest.number, expectedHeadSha: head });
      assert.equal((await host.pullRequest(pullRequest.number)).status, "merged");
    },
  },
  {
    name: "a merged pull request names the commit main moved to, and an open one names none",
    check: async (given) => {
      const { host, sha } = given;
      const pullRequest = await openPullRequest(given);
      assert.equal(await host.mergeCommit(pullRequest.number), undefined);
      await host.merge({ number: pullRequest.number, expectedHeadSha: sha });
      assert.equal(await host.mergeCommit(pullRequest.number), await host.mainHead());
    },
  },
];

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
    name: "a pull request names when it opened, and every read gives the same time",
    check: async (given) => {
      const { host, branch } = given;
      const pullRequest = await openPullRequest(given);
      assert.ok(!Number.isNaN(Date.parse(pullRequest.createdAt)), `a time: ${pullRequest.createdAt}`);
      assert.equal((await host.pullRequest(pullRequest.number)).createdAt, pullRequest.createdAt);
      assert.equal((await host.findPullRequest(branch))?.createdAt, pullRequest.createdAt);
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
      assert.deepEqual(await host.pullRequest(pullRequest.number), {
        number: pullRequest.number,
        status: "merged",
        headSha: sha,
        createdAt: pullRequest.createdAt,
      });
      await assert.rejects(host.merge({ number: pullRequest.number, expectedHeadSha: sha }));
    },
  },
];
