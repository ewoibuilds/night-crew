import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialError } from "../adapters/ask.js";
import { GIT_TOKEN_VARIABLE, GitHub, gitRefusal, gitRemoteInvocation, type GitHubSettings } from "../adapters/github.js";
import { isCount, isObject, isString } from "../adapters/http.js";
import { SonarQube, type SonarSettings } from "../adapters/sonarqube.js";
import { buildBlocks } from "../notify/blocks.js";
import { probeContent, type ProbeCheck } from "../notify/messages.js";
import { SlackWebhook, type SlackSettings } from "../notify/slack.js";
import type { Mask } from "../runlog/mask.js";
import type { Clock } from "../util/clock.js";
import { limitText } from "../util/limit-text.js";

const GIT_TIMEOUT_MS = 60_000;
const REFUSED = new Set([403, 404]);

interface SecretList {
  readonly total_count: number;
  readonly secrets: readonly unknown[];
}

/** A count, and never more listed secrets than it counts, so a count of 0 beside a listed secret is no answer. */
const isSecretList = (value: unknown): value is SecretList =>
  isObject(value) && isCount(value["total_count"]) && Array.isArray(value["secrets"]) && value["secrets"].length <= value["total_count"];

export interface ProbeSettings {
  readonly sonar: SonarSettings;
  readonly github: GitHubSettings;
  readonly slack: SlackSettings;
}

export interface ProbeOptions {
  readonly settings: ProbeSettings;
  readonly clock: Pick<Clock, "now" | "sleep">;
  readonly signal: AbortSignal;
  readonly mask: Mask;
  readonly timeoutMs?: number;
}

export interface ProbeResult {
  readonly lines: readonly string[];
  readonly exitCode: number;
}

/** Checks of the token and what it may do. A refused credential in any check counts too. */
const CREDENTIAL_CHECKS = new Set(["Login", "Token scopes", "Permission", "Admin reads", "Actions secrets", "Receive-pack"]);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface GitResult {
  readonly exitCode: number;
  readonly stderr: string;
}

/** `git` is NIGHTCREW_GIT, an absolute path. */
function runGit(git: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>, signal: AbortSignal): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(git, [...args], { cwd, env: { ...env }, timeout: GIT_TIMEOUT_MS, signal, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stderr }));
  });
}

/**
 * Reads, and never changes anything: no push, no pull request, no merge. It checks that the GitHub token can push to
 * the fork and do nothing more, and sends one `probe` message to the report route. Only the owner runs it.
 */
export class Probe {
  private readonly sonar: SonarQube;
  private readonly github: GitHub;
  private readonly checks: ProbeCheck[] = [];

  constructor(private readonly options: ProbeOptions) {
    const { settings, clock, signal, mask, timeoutMs } = options;
    const common = { clock, signal, mask, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
    this.sonar = new SonarQube({ settings: settings.sonar, ...common });
    this.github = new GitHub({ settings: settings.github, ...common });
  }

  async run(): Promise<ProbeResult> {
    await this.check("SonarQube", async () => {
      const { revision, status } = await this.sonar.mainStatus();
      if (revision === undefined) return this.failed("main has no analysis");
      if (status === undefined) return this.failed(`main was analysed at ${revision}, and its gate cannot be read`);
      return `main was analysed at ${revision}, and its gate is ${status}`;
    });
    await this.check("Open issues", async () => `${await this.sonar.countOpenIssues()} open issues on main`);
    await this.check("Main head", async () => `${this.options.settings.github.mainBranch} is at ${await this.github.mainHead()}`);
    const login = await this.tokenChecks();
    await this.check("Permission", async () => {
      if (login === undefined) return this.failed("no login to check, see above");
      const path = `/repos/${this.options.settings.github.repo}/collaborators/${encodeURIComponent(login)}/permission`;
      const answer = await this.github.http.getJson({ path }, (value): value is { role_name: string } => isObject(value) && isString(value["role_name"]), "the permission");
      const role = answer?.role_name ?? "unknown";
      if (role !== "write") return this.failed(`${login} has the role ${role} on the fork, and only write is allowed`);
      return `${login} has the role write on the fork`;
    });
    await this.check("Admin reads", () => this.adminReads());
    await this.check("Actions secrets", () => this.actionsSecrets());
    await this.check("Receive-pack", () => this.receivePack());
    await this.check("Slack", () => this.slack());
    return this.result();
  }

  /** The scopes of the classic token, and the login it belongs to. */
  private async tokenChecks(): Promise<string | undefined> {
    let login: string | undefined;
    let scopes: string | null = null;
    await this.check("Login", async () => {
      const answer = await this.github.http.request({ path: "/user" });
      scopes = answer.headers.get("x-oauth-scopes");
      const user = this.github.http.parse(answer, (value): value is { login: string } => isObject(value) && isString(value["login"]), "the user");
      login = user.login;
      return `the token belongs to ${login}`;
    });
    await this.check("Token scopes", async () => {
      if (login === undefined) return this.failed("GET /user was not answered, see above");
      if (scopes === null) return this.failed("GitHub named no scopes, so this is not a classic token");
      const named = (scopes as string).split(",").map((scope) => scope.trim()).filter((scope) => scope !== "");
      if (named.length !== 1 || named[0] !== "repo") return this.failed(`the token has the scopes [${named.join(", ")}], and only repo is allowed`);
      return "the token has the repo scope only";
    });
    return login;
  }

  /** Only an admin can read hooks and deploy keys. A token that can is more than the crew needs. */
  private async adminReads(): Promise<string> {
    const repo = `/repos/${this.options.settings.github.repo}`;
    const readable: string[] = [];
    for (const path of [`${repo}/hooks`, `${repo}/keys`]) {
      const answer = await this.github.http.request({ path, accept: [...REFUSED] });
      if (!REFUSED.has(answer.status)) readable.push(`${path} answered ${answer.status}`);
    }
    if (readable.length > 0) return this.failed(`admin reads are allowed: ${readable.join(", ")}`);
    return "hooks and deploy keys are refused";
  }

  /**
   * Any write collaborator can list and overwrite Actions secrets, so the fork must hold none: its workflow gets its
   * SonarQube token through OIDC and reads no stored secret. Only a 200 with a count of 0 passes.
   */
  private async actionsSecrets(): Promise<string> {
    const path = `/repos/${this.options.settings.github.repo}/actions/secrets`;
    const answer = await this.github.http.request({ path, accept: [...REFUSED] });
    if (REFUSED.has(answer.status)) return this.failed(`${path} answered ${answer.status}, so the fork's Actions secrets cannot be counted`);
    const { total_count: count } = this.github.http.parse(answer, isSecretList, "the fork's Actions secrets");
    if (count > 0) return this.failed(`the fork holds ${count} Actions secrets; its workflow needs none, and a write account can overwrite them`);
    return "the fork holds no Actions secrets";
  }

  /**
   * `git push --dry-run` with the push's own helper, config and environment, from a throwaway repository with one
   * empty commit, to a name nobody uses. Git reads the receive-pack advertisement, which needs push rights, and sends
   * nothing.
   */
  private async receivePack(): Promise<string> {
    const { github } = this.options.settings;
    const { url, config, env } = gitRemoteInvocation(github, github.token);
    // Only the dry-run push gets the token; making the throwaway repository needs none.
    const quietEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name !== GIT_TOKEN_VARIABLE));
    const folder = mkdtempSync(join(tmpdir(), "night-crew-probe-"));
    const identity = ["-c", "user.name=night-crew probe", "-c", "user.email=probe@night-crew.invalid", "-c", "core.hooksPath=/dev/null"];
    try {
      const { signal } = this.options;
      for (const args of [["init", "-q"], [...identity, "commit", "-q", "--allow-empty", "-m", "probe"]]) {
        const made = await runGit(github.git, args, folder, quietEnv, signal);
        if (made.exitCode !== 0) return this.failed(`the throwaway repository could not be made: ${this.options.mask(made.stderr.trim())}`);
      }
      const branch = `nightcrew/probe-${randomBytes(4).toString("hex")}`;
      const pushed = await runGit(github.git, [...config, "push", "--dry-run", "--porcelain", url, `HEAD:refs/heads/${branch}`], folder, env, signal);
      if (pushed.exitCode === 0) return `git may push to ${github.repo} (dry run to ${branch}, nothing sent)`;
      const refused = gitRefusal(github, pushed.stderr, "git push --dry-run");
      if (refused !== undefined) return this.failed(refused.message);
      return this.failed(`git push --dry-run failed: ${limitText(this.options.mask(pushed.stderr.trim()), 512)}`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  private async slack(): Promise<string> {
    const { settings, mask, clock, signal } = this.options;
    const url = settings.slack.webhooks.report;
    if (url === undefined || url === "") return this.failed("SLACK_WEBHOOK_REPORT is not set");
    const webhook = new SlackWebhook("report", url, {
      mask,
      clock,
      signal,
      ...(settings.slack.timeoutMs === undefined ? {} : { timeoutMs: settings.slack.timeoutMs }),
      ...(settings.slack.allowPlainHttp === true ? { allowPlainHttp: true } : {}),
    });
    // The message lists this check too: whoever reads it knows that it reached the report route.
    const content = probeContent([...this.checks, { name: "Slack", ok: true, text: "this message reached the report route", credential: false }]);
    const body = buildBlocks({ kind: "probe", content, runId: "probe", time: clock.now().toISOString() }, mask);
    const sent = await webhook.send(body);
    if (!sent.ok) return this.failed(`the probe message was not sent: ${sent.error}`);
    return "a probe message was sent to the report route";
  }

  private failed(text: string): never {
    throw new ProbeFailure(text);
  }

  /** A refused token, like any other failure, is a failed check here, never a thrown error. */
  private async check(name: string, work: () => Promise<string>): Promise<void> {
    try {
      this.checks.push({ name, ok: true, text: this.options.mask(await work()), credential: CREDENTIAL_CHECKS.has(name) });
    } catch (error) {
      const text = error instanceof ProbeFailure || error instanceof CredentialError ? error.message : `no answer: ${errorText(error)}`;
      this.checks.push({ name, ok: false, text: this.options.mask(text), credential: CREDENTIAL_CHECKS.has(name) || error instanceof CredentialError });
    }
  }

  private result(): ProbeResult {
    const lines = this.checks.map(({ name, ok, text }) => `${ok ? "OK    " : "FAILED"} ${name}: ${text}`);
    const failed = this.checks.filter(({ ok }) => !ok).map(({ name }) => name);
    if (failed.length === 0) return { lines: [...lines, `All ${this.checks.length} checks passed.`], exitCode: 0 };
    return { lines: [...lines, `FAILED: ${failed.length} of ${this.checks.length} checks: ${failed.join(", ")}.`], exitCode: 1 };
  }
}

class ProbeFailure extends Error {
  override readonly name = "ProbeFailure";
}
