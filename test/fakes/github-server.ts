import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { FakeHttp, sendJson, TEST_TOKEN, type Recorded } from "../support/fake-http.js";
import { tempFolder } from "../support/files.js";
import { GIT } from "../support/git.js";

const run = promisify(execFile);

export const OWNER = "crew-owner";
export const REPO = `${OWNER}/library`;
export const MAIN = "master";
/** A token GitHub knows, which may read the fork and not write to it. */
export const READ_ONLY_TOKEN = "not-a-real-read-only-token-for-tests";

const IDENTITY = {
  GIT_AUTHOR_NAME: "Fake GitHub",
  GIT_AUTHOR_EMAIL: "fake@example.invalid",
  GIT_COMMITTER_NAME: "Fake GitHub",
  GIT_COMMITTER_EMAIL: "fake@example.invalid",
};

export const gitEnv = (): Record<string, string> => ({
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  ...IDENTITY,
});

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run(GIT, ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv() });
  return stdout.trim();
}

export interface FakePull {
  readonly number: number;
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly base: string;
  headSha: string;
  state: "open" | "closed";
  mergedAt: string | null;
}

export interface FakeGitHubOptions {
  /** The `x-oauth-scopes` header of every answer. */
  scopes: string;
  login: string;
  role: string;
  /** Hooks and deploy keys can be read, as with an admin token. */
  adminReadable: boolean;
  /** The names of the fork's Actions secrets, which any write account can list. */
  actionsSecrets: string[];
  /** When set, the body of a 200 for the Actions secrets instead of the list above. */
  actionsSecretsBody: unknown;
  /** The next answers to GET requests, before the fake answers itself. */
  queued: { status: number; body: unknown; headers?: Record<string, string> }[];
}

type Access = "write" | "read" | undefined;

/**
 * GitHub on 127.0.0.1: the REST calls the crew makes, and git smart HTTP through `git http-backend` into a bare
 * repository. A wrong token gets 401 and a read-only token gets 403, as on github.com.
 */
export class FakeGitHub {
  readonly pulls: FakePull[] = [];
  readonly options: FakeGitHubOptions = {
    scopes: "repo",
    login: "crew-bot",
    role: "write",
    adminReadable: false,
    actionsSecrets: [],
    actionsSecretsBody: undefined,
    queued: [],
  };

  private constructor(
    readonly http: FakeHttp,
    /** GIT_PROJECT_ROOT. The bare repository is `<root>/<owner>/library.git`. */
    readonly root: string,
    /** A clone that holds main and the test's own commits. */
    readonly work: string,
  ) {}

  get origin(): string {
    return this.http.origin;
  }

  get bare(): string {
    return join(this.root, `${REPO}.git`);
  }

  static async start(t: TestContext): Promise<FakeGitHub> {
    const folder = tempFolder(t, "github");
    const root = join(folder, "remote");
    const work = join(folder, "work");
    mkdirSync(join(root, OWNER), { recursive: true });
    mkdirSync(work, { recursive: true });
    await git(join(root, OWNER), "init", "-q", "--bare", "-b", MAIN, "library.git");
    await git(work, "init", "-q", "-b", MAIN);
    writeFileSync(join(work, "module.py"), "unused = 1\n");
    await git(work, "add", "module.py");
    await git(work, "commit", "-q", "-m", "start");
    await git(work, "push", "-q", join(root, `${REPO}.git`), `${MAIN}:refs/heads/${MAIN}`);
    let fake: FakeGitHub | undefined;
    const http = await FakeHttp.start(t, (request, response) => fake?.answer(request, response));
    fake = new FakeGitHub(http, root, work);
    return fake;
  }

  /** A new commit in the work clone, on top of main. It is on GitHub only once it is pushed. */
  async commit(name: string): Promise<string> {
    await git(this.work, "checkout", "-q", "--detach", MAIN);
    writeFileSync(join(this.work, "module.py"), `unused = 1\n# ${name}\n`);
    await git(this.work, "commit", "-q", "-am", name);
    return git(this.work, "rev-parse", "HEAD");
  }

  async head(branch: string): Promise<string | undefined> {
    return git(this.bare, "rev-parse", "--verify", "-q", `refs/heads/${branch}`).catch(() => undefined);
  }

  async parents(sha: string): Promise<string[]> {
    return (await git(this.bare, "rev-list", "--parents", "-n", "1", sha)).split(" ").slice(1);
  }

  private access(request: Recorded): Access {
    const value = request.headers.authorization ?? "";
    let token = "";
    if (value.startsWith("Bearer ")) token = value.slice("Bearer ".length);
    if (value.startsWith("Basic ")) token = Buffer.from(value.slice("Basic ".length), "base64").toString("utf8").split(":").slice(1).join(":");
    if (token === TEST_TOKEN) return "write";
    if (token === READ_ONLY_TOKEN) return "read";
    return undefined;
  }

  private async answer(request: Recorded, response: ServerResponse): Promise<void> {
    const url = new URL(request.url, this.origin);
    if (url.pathname.startsWith(`/${REPO}.git/`)) return this.gitHttp(request, url, response);
    const respond = (status: number, body: unknown, headers: Record<string, string> = {}): void =>
      sendJson(response, status, body, { "x-oauth-scopes": this.options.scopes, ...headers });
    const access = this.access(request);
    if (access === undefined) return respond(401, { message: "Bad credentials" });
    const queued = request.method === "GET" ? this.options.queued.shift() : undefined;
    if (queued !== undefined) return respond(queued.status, queued.body, queued.headers);
    const write = request.method !== "GET";
    if (write && access !== "write") return respond(403, { message: "Resource not accessible by personal access token" });
    const found = await this.rest(request, url, access);
    respond(found.status, found.body);
  }

  private async rest(request: Recorded, url: URL, access: Access): Promise<{ status: number; body: unknown }> {
    const path = url.pathname;
    const repo = `/repos/${REPO}`;
    const notFound = { status: 404, body: { message: "Not Found" } };
    if (path === "/user") return { status: 200, body: { login: this.options.login } };
    if (path === `${repo}/collaborators/${this.options.login}/permission`) {
      return { status: 200, body: { permission: this.options.role === "maintain" ? "write" : this.options.role, role_name: this.options.role } };
    }
    if (path === `${repo}/hooks` || path === `${repo}/keys`) {
      return this.options.adminReadable && access === "write" ? { status: 200, body: [] } : notFound;
    }
    if (path === `${repo}/actions/secrets`) {
      if (access !== "write") return { status: 403, body: { message: "Resource not accessible by personal access token" } };
      if (this.options.actionsSecretsBody !== undefined) return { status: 200, body: this.options.actionsSecretsBody };
      const names = this.options.actionsSecrets;
      const at = "2026-12-01T00:00:00Z";
      return { status: 200, body: { total_count: names.length, secrets: names.map((name) => ({ name, created_at: at, updated_at: at })) } };
    }
    const ref = `${repo}/git/ref/heads/`;
    if (path.startsWith(ref)) {
      const branch = path.slice(ref.length).split("/").map(decodeURIComponent).join("/");
      const sha = await this.head(branch);
      return sha === undefined ? notFound : { status: 200, body: { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } } };
    }
    if (path === `${repo}/pulls` && request.method === "GET") {
      const head = url.searchParams.get("head") ?? "";
      const branch = head.startsWith(`${OWNER}:`) ? head.slice(OWNER.length + 1) : "";
      const list = await Promise.all(this.pulls.filter((pull) => pull.branch === branch).map((pull) => this.view(pull)));
      return { status: 200, body: list };
    }
    if (path === `${repo}/pulls` && request.method === "POST") return this.open(JSON.parse(request.body) as Record<string, unknown>);
    const pull = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)(\/merge)?$/u.exec(path);
    const found = this.pulls.find(({ number }) => number === Number(pull?.[1]));
    if (pull === null || found === undefined) return notFound;
    if (pull[2] === undefined) return { status: 200, body: await this.view(found) };
    return this.merge(found, JSON.parse(request.body) as Record<string, unknown>);
  }

  private async view(pull: FakePull): Promise<unknown> {
    if (pull.state === "open") pull.headSha = (await this.head(pull.branch)) ?? pull.headSha;
    return { number: pull.number, state: pull.state, merged_at: pull.mergedAt, head: { sha: pull.headSha, ref: pull.branch }, title: pull.title };
  }

  private async open(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const branch = String(body["head"]);
    const sha = await this.head(branch);
    if (sha === undefined) return { status: 422, body: { message: "Validation Failed", errors: [{ field: "head", code: "invalid" }] } };
    if (this.pulls.some((pull) => pull.branch === branch && pull.state === "open")) {
      return { status: 422, body: { message: "Validation Failed", errors: [{ message: `A pull request already exists for ${OWNER}:${branch}.` }] } };
    }
    const pull: FakePull = {
      number: this.pulls.length + 1,
      branch,
      title: String(body["title"]),
      body: String(body["body"]),
      base: String(body["base"]),
      headSha: sha,
      state: "open",
      mergedAt: null,
    };
    this.pulls.push(pull);
    return { status: 201, body: await this.view(pull) };
  }

  /** A merge commit, as GitHub's `merge` method makes. */
  private async merge(pull: FakePull, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    await this.view(pull);
    if (pull.state !== "open") return { status: 405, body: { message: "Pull Request is not mergeable" } };
    if (body["sha"] !== pull.headSha) return { status: 409, body: { message: "Head branch was modified. Review and try the merge again." } };
    if (body["merge_method"] !== "merge") return { status: 422, body: { message: "Invalid merge method" } };
    const main = await this.head(pull.base);
    if (main === undefined) return { status: 422, body: { message: "Base does not exist" } };
    const tree = (await git(this.bare, "merge-tree", "--write-tree", main, pull.headSha)).split("\n", 1)[0] ?? "";
    const merged = await git(this.bare, "commit-tree", tree, "-p", main, "-p", pull.headSha, "-m", `Merge pull request #${pull.number}`);
    await git(this.bare, "update-ref", `refs/heads/${pull.base}`, merged, main);
    pull.state = "closed";
    pull.mergedAt = new Date().toISOString();
    return { status: 200, body: { sha: merged, merged: true, message: "Pull Request successfully merged" } };
  }

  /** git smart HTTP. Every git request needs the token, and a push needs write access. */
  private async gitHttp(request: Recorded, url: URL, response: ServerResponse): Promise<void> {
    const access = this.access(request);
    if (access === undefined) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
      response.end();
      return;
    }
    const pushing = url.searchParams.get("service") === "git-receive-pack" || url.pathname.endsWith("/git-receive-pack");
    if (pushing && access !== "write") {
      response.writeHead(403, { "Content-Type": "text/plain" });
      response.end(`Permission to ${REPO}.git denied.\n`);
      return;
    }
    const child = spawn(GIT, ["http-backend"], {
      env: {
        ...gitEnv(),
        GIT_PROJECT_ROOT: this.root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        CONTENT_LENGTH: String(request.bytes.length),
        REMOTE_USER: "x-access-token",
        REMOTE_ADDR: "127.0.0.1",
        ...(request.headers["content-encoding"] === undefined ? {} : { HTTP_CONTENT_ENCODING: String(request.headers["content-encoding"]) }),
      },
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stdin.end(request.bytes);
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    const output = Buffer.concat(chunks);
    let end = output.indexOf("\r\n\r\n");
    let skip = 4;
    if (end === -1) {
      end = output.indexOf("\n\n");
      skip = 2;
    }
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of output.subarray(0, end).toString("utf8").split(/\r?\n/u)) {
      const at = line.indexOf(":");
      if (at === -1) continue;
      const name = line.slice(0, at).trim();
      const value = line.slice(at + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else headers[name] = value;
    }
    response.writeHead(status, headers);
    response.end(output.subarray(end + skip));
  }
}
