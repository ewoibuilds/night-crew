import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorktreeDiff, Worktrees, WorktreeState } from "../../src/adapters/types.js";
import { sha256 } from "../../src/util/hash.js";
import { BEFORE_THE_NIGHT, type FakeWorld, type Files } from "./world.js";

const HEAD = ".fake-head";

/** The Python files of a worktree, and every other file its base commit tracks. Caches the checks leave are not files of the commit. */
function readFiles(folder: string, tracked: Files): Files {
  const names = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  const paths = names.map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1));
  const wanted = paths
    .filter((path) => path !== HEAD && (path.endsWith(".py") || Object.hasOwn(tracked, path)))
    .sort((a, b) => a.localeCompare(b, "en"));
  return Object.fromEntries(wanted.map((path) => [path, readFileSync(join(folder, path), "utf8")]));
}

function patchOf(file: string, before: string, after: string): string {
  const old = new Set(before.split("\n"));
  const now = new Set(after.split("\n"));
  const removed = [...old].filter((line) => !now.has(line)).map((line) => `-${line}`);
  const added = [...now].filter((line) => !old.has(line)).map((line) => `+${line}`);
  const hunk = `@@ -1,${removed.length} +1,${added.length} @@`;
  return [`--- a/${file}`, `+++ b/${file}`, hunk, ...removed, ...added].join("\n");
}

export class FakeWorktrees implements Worktrees {
  constructor(private readonly world: FakeWorld) {}

  /** Each fetch of main is counted, as `mainFileHash` fetches too. */
  async fetchMain(): Promise<string> {
    this.world.count("fetch_main", "main");
    return this.world.state.mainSha;
  }

  async mainFileHash(file: string): Promise<string | undefined> {
    this.world.count("fetch_main", file);
    const content = this.world.files(this.world.state.mainSha)[file];
    return content === undefined ? undefined : sha256(content);
  }

  async fileHash(file: string, sha: string): Promise<string | undefined> {
    const content = this.world.files(sha)[file];
    return content === undefined ? undefined : sha256(content);
  }

  async create(worktree: string, baseSha: string): Promise<void> {
    this.world.count("worktree", worktree);
    if (existsSync(worktree)) throw new Error("A worktree is never used twice.");
    mkdirSync(worktree, { recursive: true });
    for (const [file, content] of Object.entries(this.world.files(baseSha))) {
      mkdirSync(dirname(join(worktree, file)), { recursive: true });
      writeFileSync(join(worktree, file), content);
    }
    writeFileSync(join(worktree, HEAD), baseSha);
  }

  async remove(worktree: string): Promise<void> {
    rmSync(worktree, { recursive: true, force: true });
  }

  async inspect(worktree: string): Promise<WorktreeState | undefined> {
    if (!existsSync(join(worktree, HEAD))) return undefined;
    const headSha = this.head(worktree);
    return { headSha, contentHash: sha256(JSON.stringify(readFiles(worktree, this.world.files(headSha)))) };
  }

  async diff(worktree: string, baseSha: string): Promise<WorktreeDiff> {
    const before = this.world.files(baseSha);
    const after = readFiles(worktree, before);
    const files = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]);
    return { files, patch: files.map((file) => patchOf(file, before[file] ?? "", after[file] ?? "")).join("\n") };
  }

  async commit(worktree: string): Promise<string> {
    const head = this.head(worktree);
    const sha = this.world.addCommit(readFiles(worktree, this.world.files(head)), [head]);
    writeFileSync(join(worktree, HEAD), sha);
    return sha;
  }

  async fetchBranch(branch: string): Promise<string> {
    this.world.count("fetch_branch", branch);
    const found = this.world.state.branches[branch];
    if (found === undefined) throw new Error(`The branch ${branch} does not exist.`);
    return found.sha;
  }

  async parents(sha: string): Promise<readonly string[]> {
    this.world.files(sha);
    return this.world.parentsOf(sha);
  }

  /** A commit GitHub made has its time; the others were made before the night. */
  async committedAt(sha: string): Promise<string> {
    this.world.files(sha);
    return this.world.state.commitTimes?.[sha] ?? BEFORE_THE_NIGHT;
  }

  private head(worktree: string): string {
    return readFileSync(join(worktree, HEAD), "utf8");
  }
}
