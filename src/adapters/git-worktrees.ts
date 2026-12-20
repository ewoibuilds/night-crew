import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { Mask } from "../runlog/mask.js";
import { sha256 } from "../util/hash.js";
import { limitText } from "../util/limit-text.js";
import { gitFailure, gitFirstLine, gitRemoteInvocation, type GitRemote } from "./github.js";
import type { CheckSource } from "./sandboxed-checks.js";
import { GitError, WorktreeTamperedError, type WorktreeDiff, type Worktrees, type WorktreeState } from "./types.js";

/** The crew's own copy of the fork's main, so that no branch of the clone is ever moved. */
export const MAIN_REF = "refs/nightcrew/main";
/** Where a crew branch is fetched to, so that no branch of the clone is ever moved. */
export const BRANCH_REFS = "refs/nightcrew/pr";

const LOCAL_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 120_000;
const SHA = /^[0-9a-f]{40}$/u;

/** No hook, no file monitor, no signing, and no identity that git guesses: only the clone's own user.name and email. */
const LOCAL_CONFIG = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "commit.gpgSign=false", "user.useConfigOnly=true", "core.quotePath=false"].flatMap(
  (setting) => ["-c", setting],
);

/** Built from nothing: no variable of the crew reaches git, and no system or user configuration is read. */
const LOCAL_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

const DIFF_OPTIONS = ["--cached", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

export interface GitWorktreesOptions {
  /** NIGHTCREW_GIT: the absolute path of the git program. */
  readonly git: string;
  /** The fork clone on the run host. Each attempt gets a worktree of it. */
  readonly clone: string;
  readonly remote: GitRemote;
  /** Only in the environment of a fetch, never in an argument. */
  readonly token: string;
  readonly mainBranch: string;
  readonly mask: Mask;
}

interface GitRun {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: string;
  /** True when git was stopped by a signal, which is its timeout: the crew passes it no other. */
  readonly timedOut: boolean;
}

interface GitCall {
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

function assertSha(sha: string): void {
  if (!SHA.test(sha)) throw new Error(`Only a full commit sha is used: ${sha}`);
}

/** A path inside the repository, as git names it. */
function assertRepoPath(file: string): void {
  const parts = file.split("/");
  if (file === "" || isAbsolute(file) || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`Not a path inside the repository: ${file}`);
  }
}

/**
 * The sha256 over every file, link and folder of the worktree except `.git`: committed, untracked and ignored alike.
 * A file's executable bit is part of it.
 */
export function worktreeContentHash(worktree: string): string {
  const hash = createHash("sha256");
  const entries = readdirSync(worktree, { recursive: true, withFileTypes: true })
    .map((entry) => relative(worktree, join(entry.parentPath, entry.name)))
    .filter((path) => path !== ".git" && !path.startsWith(".git/"))
    .sort((a, b) => (a < b ? -1 : Number(a > b)));
  for (const path of entries) {
    const full = join(worktree, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) hash.update(`L\0${path}\0${readlinkSync(full)}\0`);
    else if (stat.isDirectory()) hash.update(`D\0${path}\0`);
    else if (stat.isFile()) hash.update(`F\0${path}\0${(stat.mode & 0o111) === 0 ? "-" : "x"}\0${sha256(readFileSync(full))}\0`);
    else hash.update(`O\0${path}\0`);
  }
  return hash.digest("hex");
}

const GITDIR_LINE = /^gitdir: ([^\n]+)\n?$/u;

/**
 * Says what is wrong with a worktree's `.git`, or undefined when it is the one `git worktree add` made from the clone: a
 * regular file (no folder, no link) whose only content is a `gitdir:` line naming a folder in the clone's
 * `.git/worktrees`, and that folder's own `gitdir` names this worktree back. Reads files only, never runs git.
 */
export function worktreeGitProblem(clone: string, worktree: string): string | undefined {
  const dotGit = join(worktree, ".git");
  const stat = lstatSync(dotGit, { throwIfNoEntry: false });
  if (stat === undefined) return ".git is missing";
  if (stat.isSymbolicLink()) return ".git is a link";
  if (stat.isDirectory()) return ".git is a folder";
  if (!stat.isFile()) return ".git is not a regular file";
  const line = GITDIR_LINE.exec(readFileSync(dotGit, "utf8"));
  if (line === null) return ".git holds more or other than one gitdir: line";
  const gitdir = line[1] ?? "";
  const id = basename(gitdir);
  if (dirname(gitdir) !== join(realpathSync(join(clone, ".git")), "worktrees") || id === "." || id === "..") {
    return "its gitdir: line names no worktree folder of the clone";
  }
  const back = join(gitdir, "gitdir");
  const backStat = lstatSync(back, { throwIfNoEntry: false });
  if (backStat?.isFile() !== true || readFileSync(back, "utf8").trim() !== join(realpathSync(worktree), ".git")) {
    return "its gitdir: line names the worktree folder of another worktree";
  }
  return undefined;
}

/** Real worktrees of the fork clone. Git runs by its absolute path, with no hook and a minimal environment. */
export class GitWorktrees implements Worktrees, CheckSource {
  constructor(private readonly options: GitWorktreesOptions) {
    if (!isAbsolute(options.git)) throw new Error("git is only run by its absolute path (NIGHTCREW_GIT).");
    if (!isAbsolute(options.clone)) throw new Error("The fork clone must be an absolute path.");
  }

  async mainFileHash(file: string): Promise<string | undefined> {
    return this.blobHash(await this.fetchMain(), file);
  }

  async fileHash(file: string, sha: string): Promise<string | undefined> {
    await this.assertCommit(sha);
    return this.blobHash(sha, file);
  }

  /** A base commit the clone does not have yet is fetched from the fork's main first. */
  async create(worktree: string, baseSha: string): Promise<void> {
    assertSha(baseSha);
    if (!isAbsolute(worktree)) throw new Error("A worktree must be an absolute path.");
    if (existsSync(worktree)) throw new Error("A worktree is never used twice.");
    if (!(await this.hasCommit(baseSha))) await this.fetchMain();
    await this.assertCommit(baseSha);
    await this.ok(this.options.clone, "worktree add", ["worktree", "add", "--detach", "-q", worktree, baseSha]);
  }

  async remove(worktree: string): Promise<void> {
    if (existsSync(worktree)) await this.ok(this.options.clone, "worktree remove", ["worktree", "remove", "--force", "--force", worktree]);
    await this.ok(this.options.clone, "worktree prune", ["worktree", "prune"]);
  }

  async inspect(worktree: string): Promise<WorktreeState | undefined> {
    if (!existsSync(join(worktree, ".git"))) return undefined;
    const head = await this.run(worktree, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (head.code !== 0) return undefined;
    return { headSha: head.stdout.toString("utf8").trim(), contentHash: worktreeContentHash(worktree) };
  }

  /** Every change counts, also a new file: all of it is staged first. A rename is a removal and an addition. */
  async diff(worktree: string, baseSha: string): Promise<WorktreeDiff> {
    assertSha(baseSha);
    await this.ok(worktree, "add", ["add", "-A"]);
    const names = await this.ok(worktree, "diff", ["diff", ...DIFF_OPTIONS, "--name-only", "-z", baseSha]);
    const patch = await this.ok(worktree, "diff", ["diff", ...DIFF_OPTIONS, "--src-prefix=a/", "--dst-prefix=b/", baseSha]);
    return {
      files: names.toString("utf8").split("\0").filter((name) => name !== ""),
      patch: patch.toString("utf8").replace(/\n$/u, ""),
    };
  }

  /** Commits everything in the worktree with the clone's own identity, and returns the new commit. */
  async commit(worktree: string, message: string): Promise<string> {
    await this.ok(worktree, "add", ["add", "-A"]);
    await this.ok(worktree, "commit", ["commit", "-q", "-m", message]);
    return (await this.ok(worktree, "rev-parse", ["rev-parse", "--verify", "HEAD^{commit}"])).toString("utf8").trim();
  }

  /** Writes the files of a commit into a folder through an index of its own, so the clone's index never changes. */
  async exportTree(sha: string, folder: string): Promise<void> {
    await this.assertCommit(sha);
    const scratch = mkdtempSync(join(tmpdir(), "night-crew-index-"));
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    try {
      await this.ok(this.options.clone, "read-tree", ["read-tree", sha], { env });
      await this.ok(this.options.clone, "checkout-index", ["checkout-index", "-a", `--prefix=${folder}/`], { env });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Why the clone cannot be the base of a night, or undefined when it can: it must have no change of its own, and its
   * own config must name the identity that commits use.
   */
  async cloneProblem(): Promise<string | undefined> {
    const { clone } = this.options;
    const status = (await this.ok(clone, "status", ["status", "--porcelain", "--untracked-files=normal"])).toString("utf8").trim();
    if (status !== "") return `the clone has changes of its own: ${limitText(status, 256)}`;
    const missing: string[] = [];
    for (const key of ["user.name", "user.email"]) {
      const found = await this.run(clone, ["config", "--local", "--get", key]);
      if (found.code !== 0 || found.stdout.toString("utf8").trim() === "") missing.push(key);
    }
    return missing.length === 0 ? undefined : `the clone's own config has no ${missing.join(" and ")}, so no commit identity`;
  }

  /**
   * Fetches the fork's main into MAIN_REF and returns its commit. The token is only in this git's environment. A remote
   * that gives no answer is a GitHub `NoAnswerError`; any other failure is a `GitError` (see `gitFailure`).
   */
  async fetchMain(): Promise<string> {
    return this.fetchInto(this.options.mainBranch, MAIN_REF);
  }

  /** Fetches a crew branch into its own ref under BRANCH_REFS and returns its head. No local branch moves. */
  async fetchBranch(branch: string): Promise<string> {
    if (!branch.startsWith("nightcrew/") || /[\s+:~^?*[\\]|\.\.|@\{/u.test(branch)) throw new Error("Only the crew's own branches are fetched.");
    return this.fetchInto(branch, `${BRANCH_REFS}/${branch}`);
  }

  async parents(sha: string): Promise<readonly string[]> {
    await this.assertCommit(sha);
    const line = (await this.ok(this.options.clone, "rev-list", ["rev-list", "--parents", "-n", "1", sha])).toString("utf8").trim();
    return line.split(" ").slice(1);
  }

  async committedAt(sha: string): Promise<string> {
    await this.assertCommit(sha);
    const text = (await this.ok(this.options.clone, "show", ["show", "-s", "--format=%cI", sha])).toString("utf8").trim();
    const time = Date.parse(text);
    if (Number.isNaN(time)) throw new Error(`The commit ${sha} has no committer date git can read.`);
    return new Date(time).toISOString();
  }

  private async fetchInto(branch: string, ref: string): Promise<string> {
    const { remote, token, clone, mask } = this.options;
    const { url, config, env } = gitRemoteInvocation(remote, token);
    const refspec = `+refs/heads/${branch}:${ref}`;
    const fetched = await this.run(clone, [...config, "fetch", "--no-tags", "--no-write-fetch-head", "-q", url, refspec], { env, timeoutMs: FETCH_TIMEOUT_MS });
    if (fetched.code !== 0) {
      throw gitFailure(remote, { command: "git fetch", exitCode: fetched.code, stderr: fetched.stderr, timedOut: fetched.timedOut }, mask);
    }
    return (await this.ok(clone, "rev-parse", ["rev-parse", "--verify", `${ref}^{commit}`])).toString("utf8").trim();
  }

  private async hasCommit(sha: string): Promise<boolean> {
    assertSha(sha);
    return (await this.run(this.options.clone, ["cat-file", "-e", `${sha}^{commit}`])).code === 0;
  }

  private async assertCommit(sha: string): Promise<void> {
    if (!(await this.hasCommit(sha))) throw new Error(`The commit ${sha} is neither in the clone nor on ${this.options.mainBranch}.`);
  }

  private async blobHash(sha: string, file: string): Promise<string | undefined> {
    assertRepoPath(file);
    const type = await this.run(this.options.clone, ["cat-file", "-t", `${sha}:${file}`]);
    if (type.code !== 0 || type.stdout.toString("utf8").trim() !== "blob") return undefined;
    return sha256(await this.ok(this.options.clone, "cat-file", ["cat-file", "blob", `${sha}:${file}`]));
  }

  private async ok(cwd: string, name: string, args: readonly string[], call: GitCall = {}): Promise<Buffer> {
    const { code, stdout, stderr } = await this.run(cwd, args, call);
    const { mask } = this.options;
    if (code !== 0) throw new GitError(`git ${name}`, code, gitFirstLine(stderr, mask), limitText(mask(stderr).trim(), 512));
    return stdout;
  }

  /** Every git run inside a worktree first proves that its `.git` is the one the crew made. */
  private run(cwd: string, args: readonly string[], { env = {}, timeoutMs = LOCAL_TIMEOUT_MS }: GitCall = {}): Promise<GitRun> {
    if (cwd !== this.options.clone) {
      const problem = worktreeGitProblem(this.options.clone, cwd);
      if (problem !== undefined) return Promise.reject(new WorktreeTamperedError(basename(cwd), problem));
    }
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.git, [...LOCAL_CONFIG, ...args], {
        cwd,
        env: { ...LOCAL_ENV, ...env },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
      });
      const out: Buffer[] = [];
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr, timedOut: signal !== null }));
    });
  }
}
