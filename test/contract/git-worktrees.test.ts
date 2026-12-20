import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CredentialError, NoAnswerError } from "../../src/adapters/ask.js";
import { GitWorktrees, MAIN_REF } from "../../src/adapters/git-worktrees.js";
import { GitError, WorktreeTamperedError } from "../../src/adapters/types.js";
import { checkDiff } from "../../src/domain/guards.js";
import { createMask } from "../../src/runlog/mask.js";
import { sha256 } from "../../src/util/hash.js";
import { FakeGitHub, git, gitEnv, MAIN, REPO } from "../fakes/github-server.js";
import { TEST_TOKEN } from "../support/fake-http.js";
import { tempFolder } from "../support/files.js";
import { GIT, recordingGit } from "../support/git.js";

interface Setup {
  readonly fake: FakeGitHub;
  readonly clone: string;
  readonly root: string;
  readonly base: string;
  readonly worktrees: GitWorktrees;
}

async function setUp(t: TestContext, { token = TEST_TOKEN, gitProgram = GIT } = {}): Promise<Setup> {
  const fake = await FakeGitHub.start(t);
  const root = tempFolder(t, "clone");
  const clone = join(root, "arrow");
  await git(root, "clone", "-q", fake.bare, clone);
  await git(clone, "config", "user.name", "Clone Owner");
  await git(clone, "config", "user.email", "owner@example.invalid");
  const worktrees = new GitWorktrees({
    git: gitProgram,
    clone,
    remote: { repo: REPO, gitOrigin: fake.origin, allowPlainHttp: true },
    token,
    mainBranch: MAIN,
    mask: createMask([TEST_TOKEN]),
  });
  return { fake, clone, root, base: await git(clone, "rev-parse", "HEAD"), worktrees };
}

/** A commit on the fork's main that the clone does not have yet. */
async function newOnMain(fake: FakeGitHub, name: string): Promise<string> {
  const sha = await fake.commit(name);
  await git(fake.work, "push", "-q", fake.bare, `${sha}:refs/heads/${MAIN}`);
  return sha;
}

test("create fetches a base commit the clone lacks, with the token, and checks it out detached", async (t) => {
  const { fake, root, worktrees, clone, base } = await setUp(t);
  const next = await newOnMain(fake, "next");
  const worktree = join(root, "worktrees", "attempt-1");
  await worktrees.create(worktree, next);
  assert.equal((await worktrees.inspect(worktree))?.headSha, next);
  assert.equal(readFileSync(join(worktree, "module.py"), "utf8"), "unused = 1\n# next\n");
  assert.ok(fake.http.requests.some(({ url, headers }) => url.includes("git-upload-pack") && headers.authorization?.startsWith("Basic ")));
  assert.equal(await git(clone, "rev-parse", MAIN), base, "no branch of the clone moved");
  assert.equal(await git(clone, "rev-parse", MAIN_REF), next);
  await assert.rejects(worktrees.create(worktree, next), /never used twice/);
  await assert.rejects(worktrees.create(join(root, "worktrees", "attempt-2"), "c".repeat(40)), /neither in the clone nor on master/);
});

test("fetchBranch fetches a crew branch into its own ref, moves no branch of the clone, and parents reads a merge in order", async (t) => {
  const { fake, worktrees, clone, base } = await setUp(t);
  const candidate = await fake.commit("the candidate");
  await git(fake.work, "push", "-q", fake.bare, `${candidate}:refs/heads/nightcrew/key/attempt-1`);
  const main = await fake.advanceMain("somebody else's change");
  const tree = (await git(fake.bare, "merge-tree", "--write-tree", candidate, main)).split("\n", 1)[0] ?? "";
  const merged = await git(fake.bare, "commit-tree", tree, "-p", candidate, "-p", main, "-m", "update");
  await git(fake.bare, "update-ref", "refs/heads/nightcrew/key/attempt-1", merged);
  assert.equal(await worktrees.fetchBranch("nightcrew/key/attempt-1"), merged);
  assert.equal(await git(clone, "rev-parse", "refs/nightcrew/pr/nightcrew/key/attempt-1"), merged);
  assert.equal(await git(clone, "rev-parse", MAIN), base, "no branch of the clone moved");
  assert.deepEqual(await worktrees.parents(merged), [candidate, main]);
  assert.deepEqual(await worktrees.parents(candidate), [base]);
  await assert.rejects(worktrees.fetchBranch(MAIN), /crew's own branches/);
  await assert.rejects(worktrees.parents("c".repeat(40)), /neither in the clone nor on master/);
});

test("committedAt reads a commit's committer date as an ISO time, and only for a commit the clone has", async (t) => {
  const { fake, worktrees } = await setUp(t);
  const candidate = await fake.commit("the candidate");
  await git(fake.work, "push", "-q", fake.bare, `${candidate}:refs/heads/nightcrew/key/attempt-1`);
  const main = await fake.advanceMain("somebody else's change");
  const tree = (await git(fake.bare, "merge-tree", "--write-tree", candidate, main)).split("\n", 1)[0] ?? "";
  const env = { ...gitEnv(), GIT_COMMITTER_DATE: "2026-12-18T10:00:05+03:00", GIT_AUTHOR_DATE: "2026-12-17T08:00:00+00:00" };
  const commitTree = ["-c", "core.hooksPath=/dev/null", "commit-tree", tree, "-p", candidate, "-p", main, "-m", "update"];
  const merged = execFileSync(GIT, commitTree, { cwd: fake.bare, env, encoding: "utf8" }).trim();
  await git(fake.bare, "update-ref", "refs/heads/nightcrew/key/attempt-1", merged);
  await worktrees.fetchBranch("nightcrew/key/attempt-1");
  assert.equal(await worktrees.committedAt(merged), "2026-12-18T07:00:05.000Z", "the committer's date, not the author's");
  await assert.rejects(worktrees.committedAt("c".repeat(40)), /neither in the clone nor on master/);
});

test("diff stages everything, reads as the guards expect, and shows a rename as a removal and an addition", async (t) => {
  const { root, worktrees, base } = await setUp(t);
  const worktree = join(root, "worktrees", "attempt-1");
  await worktrees.create(worktree, base);
  writeFileSync(join(worktree, "module.py"), "used = 1\n");
  const diff = await worktrees.diff(worktree, base);
  assert.deepEqual(diff.files, ["module.py"]);
  assert.match(diff.patch, /^diff --git a\/module\.py b\/module\.py\n.*\n--- a\/module\.py\n\+\+\+ b\/module\.py\n@@ -1 \+1 @@\n-unused = 1\n\+used = 1$/su);
  assert.deepEqual(checkDiff(diff, { allowedFile: "module.py", maxDiffLines: 120, mask: createMask() }), []);

  renameSync(join(worktree, "module.py"), join(worktree, "renamed.py"));
  writeFileSync(join(worktree, "new.py"), "x = 1\n");
  assert.deepEqual((await worktrees.diff(worktree, base)).files, ["module.py", "new.py", "renamed.py"]);
});

test("commit uses the clone's own identity and runs no hook of the repository", async (t) => {
  const { root, clone, worktrees, base } = await setUp(t);
  const marker = join(root, "hook-ran");
  const hook = join(clone, ".git", "hooks", "pre-commit");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(hook, 0o755);
  await git(clone, "-c", `core.hooksPath=${join(clone, ".git", "hooks")}`, "hook", "run", "pre-commit");
  assert.ok(existsSync(marker), "the hook works when git is asked to run it");
  rmSync(marker);

  const worktree = join(root, "worktrees", "attempt-1");
  await worktrees.create(worktree, base);
  writeFileSync(join(worktree, "module.py"), "used = 1\n");
  const sha = await worktrees.commit(worktree, "fix: use the value");
  assert.equal(existsSync(marker), false, "the pre-commit hook never ran");
  assert.equal(await git(clone, "log", "-1", "--format=%an <%ae>|%cn|%s", sha), "Clone Owner <owner@example.invalid>|Clone Owner|fix: use the value");
  assert.equal((await worktrees.inspect(worktree))?.headSha, sha);
  assert.equal(await worktrees.fileHash("module.py", sha), sha256("used = 1\n"));
  assert.equal(await worktrees.fileHash("missing.py", sha), undefined);
  assert.deepEqual((await worktrees.diff(worktree, base)).files, ["module.py"]);
  assert.deepEqual((await worktrees.diff(worktree, sha)).files, []);
  await assert.rejects(worktrees.fileHash("../module.py", sha), /Not a path inside the repository/);
});

test("inspect covers untracked and ignored files, and a folder that is no worktree has no state", async (t) => {
  const { root, clone, worktrees, base } = await setUp(t);
  const worktree = join(root, "worktrees", "attempt-1");
  await worktrees.create(worktree, base);
  const first = await worktrees.inspect(worktree);
  writeFileSync(join(worktree, "untracked.txt"), "a");
  const untracked = await worktrees.inspect(worktree);
  appendFileSync(join(clone, ".git", "info", "exclude"), "*.log\n");
  writeFileSync(join(worktree, "ignored.log"), "b");
  const ignored = await worktrees.inspect(worktree);
  chmodSync(join(worktree, "module.py"), 0o755);
  const executable = await worktrees.inspect(worktree);
  const hashes = new Set([first, untracked, ignored, executable].map((state) => state?.contentHash));
  assert.equal(hashes.size, 4, "each change gives a new hash");
  assert.deepEqual(new Set([first, untracked, ignored, executable].map((state) => state?.headSha)), new Set([base]));
  assert.equal(await worktrees.inspect(join(root, "nothing")), undefined);
  mkdirSync(join(root, "plain"));
  assert.equal(await worktrees.inspect(join(root, "plain")), undefined);
});

test("cloneProblem passes a clean clone with its own identity, and names a change or a missing identity", async (t) => {
  const { fake, clone, worktrees } = await setUp(t);
  assert.equal(await worktrees.cloneProblem(), undefined);
  const next = await newOnMain(fake, "next");
  assert.equal(await worktrees.fetchMain(), next);

  writeFileSync(join(clone, "stray.txt"), "left behind\n");
  assert.match(String(await worktrees.cloneProblem()), /^the clone has changes of its own: \?\? stray\.txt$/);
  rmSync(join(clone, "stray.txt"));
  await git(clone, "config", "--unset", "user.email");
  assert.equal(await worktrees.cloneProblem(), "the clone's own config has no user.email, so no commit identity");
});

test("mainFileHash reads the fork's main after a fetch", async (t) => {
  const { fake, worktrees } = await setUp(t);
  await newOnMain(fake, "next");
  assert.equal(await worktrees.mainFileHash("module.py"), sha256("unused = 1\n# next\n"));
  assert.equal(await worktrees.mainFileHash("missing.py"), undefined);
});

test("remove deletes the worktree and prunes it from the clone", async (t) => {
  const { root, clone, worktrees, base } = await setUp(t);
  const worktree = join(root, "worktrees", "attempt-1");
  await worktrees.create(worktree, base);
  writeFileSync(join(worktree, "dirty.py"), "x = 1\n");
  await worktrees.remove(worktree);
  assert.equal(existsSync(worktree), false);
  assert.equal((await git(clone, "worktree", "list", "--porcelain")).includes(worktree), false);
  await worktrees.remove(worktree);
});

test("exportTree writes a commit's files without touching the clone's index", async (t) => {
  const { fake, clone, worktrees, base } = await setUp(t);
  const next = await newOnMain(fake, "next");
  await worktrees.mainFileHash("module.py");
  const folder = join(tempFolder(t, "export"), "base");
  mkdirSync(folder);
  await worktrees.exportTree(base, folder);
  assert.equal(readFileSync(join(folder, "module.py"), "utf8"), "unused = 1\n");
  const later = join(tempFolder(t, "export"), "base");
  mkdirSync(later);
  await worktrees.exportTree(next, later);
  assert.equal(readFileSync(join(later, "module.py"), "utf8"), "unused = 1\n# next\n");
  assert.equal(await git(clone, "status", "--porcelain"), "");
});

test("every git run has no hook, and the token never appears in an argument", async (t) => {
  const recording = recordingGit(t);
  const { fake, root, worktrees } = await setUp(t, { gitProgram: recording.path });
  const next = await newOnMain(fake, "next");
  const worktree = join(root, "worktrees", "attempt-1");
  await worktrees.create(worktree, next);
  await worktrees.diff(worktree, next);
  const calls = recording.calls();
  assert.ok(calls.some((call) => / fetch /u.test(call)));
  for (const call of calls) {
    assert.ok(call.startsWith(`${recording.path} -c core.hooksPath=/dev/null`), call);
    assert.equal(call.includes(TEST_TOKEN), false, call);
  }
  assert.throws(() => new GitWorktrees({ git: "git", clone: root, remote: { repo: REPO }, token: TEST_TOKEN, mainBranch: MAIN, mask: createMask() }), /absolute path/);
});

test("git runs in no worktree whose .git is a folder, a link, another gitdir: line or another worktree's", async (t) => {
  const recording = recordingGit(t);
  const { root, worktrees, base } = await setUp(t, { gitProgram: recording.path });
  const worktree = join(root, "worktrees", "attempt-1");
  const other = join(root, "worktrees", "attempt-2");
  await worktrees.create(worktree, base);
  await worktrees.create(other, base);
  assert.equal((await worktrees.inspect(worktree))?.headSha, base, "the crew's own .git passes");
  const dotGit = join(worktree, ".git");
  const own = readFileSync(dotGit, "utf8");

  const tamperings: [string, () => void, RegExp][] = [
    ["a folder", () => mkdirSync(dotGit), /\.git is a folder/u],
    ["a link", () => symlinkSync(join(other, ".git"), dotGit), /\.git is a link/u],
    ["a changed gitdir: line", () => writeFileSync(dotGit, `gitdir: ${join(root, "elsewhere")}\n`), /names no worktree folder of the clone/u],
    ["a second line", () => writeFileSync(dotGit, `${own}worktree = /tmp\n`), /more or other than one gitdir: line/u],
    ["the other worktree's line", () => writeFileSync(dotGit, readFileSync(join(other, ".git"), "utf8")), /another worktree/u],
  ];
  for (const [name, tamper, why] of tamperings) {
    rmSync(dotGit, { recursive: true, force: true });
    tamper();
    const before = recording.calls().length;
    for (const call of [() => worktrees.inspect(worktree), () => worktrees.diff(worktree, base), () => worktrees.commit(worktree, "m")]) {
      await assert.rejects(call(), (error: unknown) => error instanceof WorktreeTamperedError && why.test(error.message), name);
    }
    assert.equal(recording.calls().length, before, `no git command ran with ${name}`);
  }
  rmSync(dotGit, { recursive: true, force: true });
  writeFileSync(dotGit, own);
  assert.equal((await worktrees.inspect(worktree))?.headSha, base, "the crew's own line passes again");
});

test("a fetch the fork refuses is a credential error", async (t) => {
  const { fake, root, worktrees } = await setUp(t, { token: "not-the-token-the-fake-knows" });
  const next = await newOnMain(fake, "next");
  await assert.rejects(worktrees.create(join(root, "worktrees", "attempt-1"), next), CredentialError);
});

test("a fetch that reaches no server is a GitHub no-answer, so the outage path waits for it", async (t) => {
  const { clone } = await setUp(t);
  const offline = new GitWorktrees({
    git: GIT,
    clone,
    remote: { repo: REPO, gitOrigin: "http://127.0.0.1:1", allowPlainHttp: true },
    token: TEST_TOKEN,
    mainBranch: MAIN,
    mask: createMask([TEST_TOKEN]),
  });
  await assert.rejects(offline.fetchMain(), (error: unknown) => error instanceof NoAnswerError && error.outage === "GitHub");
});

test("a fetch that a stale lock file stops is a GitError that names git's first line, never a no-answer", async (t) => {
  const { fake, clone, worktrees } = await setUp(t);
  await newOnMain(fake, "next");
  mkdirSync(join(clone, ".git", "refs", "nightcrew"), { recursive: true });
  writeFileSync(join(clone, ".git", "refs", "nightcrew", "main.lock"), "");
  await assert.rejects(worktrees.fetchMain(), (error: unknown) => error instanceof GitError && /main\.lock/u.test(error.firstLine));
});
