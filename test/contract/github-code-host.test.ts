import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CredentialError } from "../../src/adapters/ask.js";
import { GIT_TOKEN_VARIABLE, GitHub, gitRemoteInvocation, safeText } from "../../src/adapters/github.js";
import { HeadChangedError, type AttemptCommand, type AttemptContext, type CommandOutcome } from "../../src/adapters/types.js";
import { createAttemptId } from "../../src/domain/attempt-id.js";
import { createMask } from "../../src/runlog/mask.js";
import { FakeGitHub, git, MAIN, OWNER, READ_ONLY_TOKEN, REPO } from "../fakes/github-server.js";
import { ManualClock } from "../support/clock.js";
import { TEST_TOKEN } from "../support/fake-http.js";
import { GIT, recordingGit } from "../support/git.js";
import { CODE_HOST_RULES, CODE_HOST_UPDATE_RULES, type CodeHostCase, type UpdateCase } from "./code-host.js";

const BRANCH = "nightcrew/key/attempt-1";

/** Runs a command as the crew does: in the worktree, with only the environment the command names. */
function runIn(worktree: string, log: AttemptCommand[]): AttemptContext["run"] {
  return (command) => {
    log.push(command);
    return new Promise<CommandOutcome>((resolve, reject) => {
      const child = spawn(command.command, [...command.args], { cwd: worktree, env: { ...command.env }, timeout: command.timeoutMs });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
    });
  };
}

interface Setup {
  readonly fake: FakeGitHub;
  readonly host: GitHub;
  readonly context: AttemptContext;
  readonly commands: AttemptCommand[];
  readonly clock: ManualClock;
}

async function setUp(t: TestContext, token = TEST_TOKEN, gitProgram = GIT): Promise<Setup> {
  const fake = await FakeGitHub.start(t);
  const clock = new ManualClock();
  const commands: AttemptCommand[] = [];
  const host = new GitHub({
    settings: { repo: REPO, token, mainBranch: MAIN, git: gitProgram, apiOrigin: fake.origin, gitOrigin: fake.origin, allowPlainHttp: true },
    clock,
    signal: new AbortController().signal,
    mask: createMask(),
    timeoutMs: 10_000,
  });
  const context: AttemptContext = {
    jobKey: "key",
    attemptId: createAttemptId(),
    worktree: fake.work,
    signal: new AbortController().signal,
    run: runIn(fake.work, commands),
  };
  return { fake, host, context, commands, clock };
}

interface GitHubCase {
  readonly fake: FakeGitHub;
  readonly commands: AttemptCommand[];
  readonly given: CodeHostCase;
}

async function createCase(t: TestContext): Promise<GitHubCase> {
  const { fake, host, context, commands } = await setUp(t);
  const sha = await fake.commit("the candidate");
  const otherSha = await fake.commit("another candidate");
  return { fake, commands, given: { host, context, branch: BRANCH, sha, otherSha } };
}

for (const { name, check } of CODE_HOST_RULES) {
  test(`the GitHub code host: ${name}`, async (t) => {
    const { fake, commands, given } = await createCase(t);
    await check(given);
    // What the rule leaves on the fork: the candidate on the branch, or no branch at all, and never the other commit.
    assert.ok([undefined, given.sha].includes(await fake.head(given.branch)), "the branch holds the candidate or nothing");
    assert.deepEqual(commands.filter(({ command }) => command !== GIT), [], "only the configured git ran");
  });
}

for (const { name, check } of CODE_HOST_UPDATE_RULES) {
  test(`the GitHub code host: ${name}`, async (t) => {
    const { fake, commands, given } = await createCase(t);
    const update: UpdateCase = {
      ...given,
      moveMain: () => fake.advanceMain("somebody else's change"),
      addCheckRun: (sha, { name, status, conclusion, app, createdAt }) => {
        const served = { name, status, conclusion, app: { slug: app }, started_at: createdAt };
        fake.options.checkRuns[sha] = [...(fake.options.checkRuns[sha] ?? []), served];
      },
      requireUpToDate: () => {
        fake.options.requireUpToDate = true;
      },
      parentsOf: (sha) => fake.parents(sha),
    };
    await check(update);
    // The branch holds the candidate, an update of it with main, or nothing; never the other commit.
    const head = await fake.head(given.branch);
    assert.ok(head === undefined || head === given.sha || (await fake.parents(head))[0] === given.sha, "the branch holds the candidate or its update");
    assert.deepEqual(commands.filter(({ command }) => command !== GIT), [], "only the configured git ran");
    const writes = fake.http.requests.filter(({ method }) => method !== "GET").map(({ method, url }) => `${method} ${new URL(url, fake.origin).pathname}`);
    assert.ok(writes.every((write) => /^(POST \/repos\/[^/]+\/[^/]+\/pulls|PUT \/repos\/[^/]+\/[^/]+\/pulls\/\d+\/(merge|update-branch)|POST \/[^/]+\/[^/]+\.git\/git-receive-pack)$/u.test(write)), writes.join(", "));
  });
}

test("a push goes to the branch through git, with no hook, no other helper and no token on the command line", async (t) => {
  const { fake, host, context, commands } = await setUp(t);
  const sha = await fake.commit("the candidate");
  const marker = join(fake.work, "hook-ran");
  const hook = join(fake.work, ".git", "hooks", "pre-push");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(hook, 0o755);
  // The hook works: git runs it when it is asked to.
  await git(fake.work, "-c", "core.hooksPath=.git/hooks", "hook", "run", "pre-push");
  assert.ok(existsSync(marker));
  rmSync(marker);

  await host.push({ context, branch: BRANCH, sha });
  assert.equal(await fake.head(BRANCH), sha);
  assert.ok(!existsSync(marker), "the repository's pre-push hook never runs");

  const [push] = commands;
  assert.equal(commands.length, 1);
  assert.equal(push?.command, GIT);
  const args = push?.args ?? [];
  for (const setting of ["core.hooksPath=/dev/null", "credential.helper=", "http.followRedirects=false", "protocol.allow=never"]) {
    assert.ok(args.includes(setting), setting);
  }
  assert.ok(args.includes(`nightcrew.attempt=${context.attemptId}`));
  assert.deepEqual(args.slice(-2), [`${fake.origin}/${REPO}.git`, `${sha}:refs/heads/${BRANCH}`]);
  for (const forbidden of ["--force", "--force-with-lease", "--no-verify", "-f"]) assert.ok(!args.includes(forbidden), forbidden);
  assert.ok(!args.some((arg) => arg.startsWith("+")));
  assert.ok(!args.some((arg) => arg.includes(TEST_TOKEN)), "the token is never on the command line");
  assert.equal(push?.env?.[GIT_TOKEN_VARIABLE], TEST_TOKEN, "only the git process's environment holds the token");
  assert.equal(push?.env?.["GIT_TERMINAL_PROMPT"], "0");
  assert.ok(fake.http.requests.every(({ url }) => !url.includes(TEST_TOKEN)), "no URL holds the token");
  assert.ok(fake.http.requests.some(({ url, headers }) => url.endsWith("/git-receive-pack") && headers.authorization?.startsWith("Basic ")));
});

test("a push runs the configured git, by the path NIGHTCREW_GIT names", async (t) => {
  const recording = recordingGit(t);
  const { fake, host, context, commands } = await setUp(t, TEST_TOKEN, recording.path);
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  assert.deepEqual(commands.map(({ command }) => command), [recording.path], "the command runner was given the configured path");
  const calls = recording.calls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.startsWith(`${recording.path} `), calls[0]);
  assert.match(calls[0] ?? "", / push --porcelain /u);
  assert.equal(await fake.head(BRANCH), sha);
});

test("a git that is not named by an absolute path is refused before anything runs", () => {
  const options = { clock: new ManualClock(), signal: new AbortController().signal, mask: createMask() };
  for (const git of ["git", "./git", "bin/git", ""]) {
    assert.throws(() => new GitHub({ ...options, settings: { repo: REPO, token: TEST_TOKEN, mainBranch: MAIN, git } }), /absolute path \(NIGHTCREW_GIT\)/u, git);
  }
});

test("the credential helper gives a username and the token only for get, and only from the environment", async () => {
  const { config, env } = gitRemoteInvocation({ repo: REPO }, TEST_TOKEN);
  const helper = config.find((setting) => setting.startsWith("credential.helper=!"))?.slice("credential.helper=!".length) ?? "";
  assert.ok(!helper.includes(TEST_TOKEN));
  const runHelper = (action: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", `${helper} "$@"`, "helper", action], { env: { ...env } });
      let out = "";
      let stdinError: NodeJS.ErrnoException | undefined;
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      // The helper may exit without reading stdin, so the write can meet a closed pipe. Only that EPIPE is fine.
      child.stdin.on("error", (error: NodeJS.ErrnoException) => (stdinError = error));
      child.on("error", reject);
      child.stdin.end("protocol=https\nhost=github.com\n\n");
      child.on("close", () => {
        if (stdinError !== undefined && stdinError.code !== "EPIPE") reject(stdinError);
        else resolve(out);
      });
    });
  assert.equal(await runHelper("get"), `username=x-access-token\npassword=${TEST_TOKEN}\n`);
  assert.equal(await runHelper("store"), "");
  assert.equal(await runHelper("erase"), "");
});

for (const [name, token] of [
  ["a wrong token", "not-the-right-token-for-tests"],
  ["a read-only token", READ_ONLY_TOKEN],
] as const) {
  test(`a push with ${name} is a credential error, and the branch does not change`, async (t) => {
    const { fake, host, context } = await setUp(t);
    const sha = await fake.commit("the candidate");
    // The REST read of the branch head works with the right token; git is given the other one.
    const pushing = new GitHub({
      settings: { repo: REPO, token, mainBranch: MAIN, git: GIT, apiOrigin: fake.origin, gitOrigin: fake.origin, allowPlainHttp: true },
      clock: new ManualClock(),
      signal: new AbortController().signal,
      mask: createMask(),
    });
    Object.defineProperty(pushing, "branchHead", { value: (branch: string) => host.branchHead(branch) });
    const error = await pushing.push({ context, branch: BRANCH, sha }).catch((caught: unknown) => caught);
    assert.ok(error instanceof CredentialError, String(error));
    assert.match(error.message, /refused NIGHTCREW_GITHUB_TOKEN \(git push/);
    assert.ok(!error.message.includes(token));
    assert.equal(await fake.head(BRANCH), undefined);
  });
}

for (const [status, token] of [
  [401, "not-the-right-token-for-tests"],
  [403, READ_ONLY_TOKEN],
] as const) {
  test(`a REST ${status} is a credential error after one request`, async (t) => {
    const { fake } = await setUp(t);
    const host = new GitHub({
      settings: { repo: REPO, token, mainBranch: MAIN, git: GIT, apiOrigin: fake.origin, gitOrigin: fake.origin, allowPlainHttp: true },
      clock: new ManualClock(),
      signal: new AbortController().signal,
      mask: createMask(),
    });
    const call = status === 401 ? host.mainHead() : host.openPullRequest({ branch: MAIN, title: "t", body: "b" });
    const error = await call.catch((caught: unknown) => caught);
    assert.ok(error instanceof CredentialError, String(error));
    assert.match(error.message, new RegExp(`: ${status}\\)`));
    assert.equal(fake.http.requests.length, 1);
  });
}

test("a merge makes a merge commit, and main is read from GitHub afterwards", async (t) => {
  const { fake, host, context } = await setUp(t);
  const before = await host.mainHead();
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  const pull = await host.openPullRequest({ branch: BRANCH, title: "fix [key]", body: "" });
  await host.merge({ number: pull.number, expectedHeadSha: sha });
  const after = await host.mainHead();
  assert.notEqual(after, sha, "main is the merge commit, not the pull request head");
  assert.deepEqual(await fake.parents(after), [before, sha]);
  const merge = fake.http.to(`/repos/${REPO}/pulls/${pull.number}/merge`)[0];
  assert.deepEqual(JSON.parse(merge?.body ?? "{}"), { sha, merge_method: "merge" });
  assert.equal(fake.pulls[0]?.base, MAIN);
});

test("a merge that GitHub refuses with 409 is a head change, and merges nothing", async (t) => {
  const { fake, host, context } = await setUp(t);
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  const pull = await host.openPullRequest({ branch: BRANCH, title: "fix [key]", body: "" });
  const main = await host.mainHead();
  await assert.rejects(host.merge({ number: pull.number, expectedHeadSha: "e".repeat(40) }), HeadChangedError);
  assert.equal(await host.mainHead(), main);
});

test("a check run names its app's slug, and its created_at wins over its started_at", async (t) => {
  const { fake, host, context } = await setUp(t);
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  fake.options.checkRuns[sha] = [
    { name: "SonarQube", status: "queued", conclusion: null, app: { slug: "github-actions" }, started_at: null, created_at: "2026-12-18T10:00:09Z" },
    { name: "tests", status: "completed", conclusion: "success", app: { slug: "github-actions" }, started_at: "2026-12-18T10:00:03Z", created_at: "2026-12-18T10:00:02Z" },
    { name: "SonarCloud Code Analysis", status: "completed", conclusion: "success", app: { slug: "sonarqubecloud" }, started_at: "2026-12-18T10:00:04Z" },
  ];
  assert.deepEqual(
    (await host.checkRuns(sha)).map(({ name, app, createdAt }) => [name, app, createdAt]),
    [
      ["SonarQube", "github-actions", "2026-12-18T10:00:09Z"],
      ["tests", "github-actions", "2026-12-18T10:00:02Z"],
      ["SonarCloud Code Analysis", "sonarqubecloud", "2026-12-18T10:00:04Z"],
    ],
  );
});

for (const [name, run] of [
  ["no app", { app: null }],
  ["an app with no slug", { app: {} }],
  ["no start time", { started_at: null }],
  ["a start time that is not a time", { started_at: "soon" }],
] as const) {
  test(`a page of check runs with ${name} is no answer`, async (t) => {
    const { fake, host, context } = await setUp(t);
    const sha = await fake.commit("the candidate");
    await host.push({ context, branch: BRANCH, sha });
    fake.options.checkRuns[sha] = [{ name: "tests", status: "completed", conclusion: "success", ...run } as never];
    await assert.rejects(host.checkRuns(sha), /the check runs of a commit does not have the expected shape/u);
  });
}

test("a rate limit makes the host wait for the reset, then ask again", async (t) => {
  const { fake, host, clock } = await setUp(t);
  const reset = Math.floor(clock.now().getTime() / 1000) + 120;
  fake.options.queued.push({ status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } });
  assert.equal(await host.mainHead(), await fake.head(MAIN));
  assert.ok(clock.monoMs() >= 120_000, `waited ${clock.monoMs()} ms`);
  assert.equal(fake.http.requests.length, 2);
});

test("titles and bodies mention nobody, link nothing, stay short and are masked", async (t) => {
  const { fake, host, context } = await setUp(t);
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  const secret = ["gh", "p_", "A1b2".repeat(9)].join("");
  const body = `ping @${OWNER} about #12 in \`x\` with ${secret} ${"long ".repeat(2_000)}`;
  await host.openPullRequest({ branch: BRANCH, title: "fix @here #1 [key]", body });
  const [pull] = fake.pulls;
  assert.equal(pull?.title, "fix \uFF20here \uFF031 [key]");
  assert.ok(!/[@#`]/u.test(pull?.body ?? "@"));
  assert.ok(!(pull?.body ?? secret).includes(secret));
  assert.ok([...(pull?.body ?? "")].length < 4_000);
  assert.equal(safeText("plain", createMask()), "plain");
});

test("pull request comments are listed from every page and added to the conversation, masked", async (t) => {
  const { fake, host, context } = await setUp(t);
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  const { number } = await host.openPullRequest({ branch: BRANCH, title: "fix [key]", body: "" });
  assert.deepEqual(await host.pullRequestComments(number), []);
  fake.comments.set(number, Array.from({ length: 150 }, (_, index) => ({ body: `older ${index}`, author: "someone-else" })));
  const secret = ["gh", "p_", "A1b2".repeat(9)].join("");
  await host.commentOnPullRequest({ number, body: `- a line with ${secret}\n\n<!-- nightcrew:handoff attempt=x kind=review -->` });
  const listed = await host.pullRequestComments(number);
  assert.equal(listed.length, 151, "both pages");
  assert.deepEqual(listed[0], { body: "older 0", author: "someone-else" });
  assert.deepEqual(listed.at(-1), { body: "- a line with [masked]\n\n<!-- nightcrew:handoff attempt=x kind=review -->", author: "crew-bot" });
  const writes = fake.http.requests.filter(({ method }) => method === "POST").map(({ url }) => new URL(url, fake.origin).pathname);
  assert.ok(writes.includes(`/repos/${REPO}/issues/${number}/comments`), writes.join(", "));
  await assert.rejects(host.pullRequestComments(99), /answered 404/u);
  await assert.rejects(host.commentOnPullRequest({ number: 0, body: "x" }), /whole number/u);
});

test("a comment without its author's login is no answer", async (t) => {
  const { fake, host, context } = await setUp(t);
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  const { number } = await host.openPullRequest({ branch: BRANCH, title: "fix [key]", body: "" });
  for (const comment of [{ id: 1, body: "x" }, { id: 1, body: "x", user: null }, { id: 1, body: "x", user: { login: "" } }]) {
    fake.options.queued.push({ status: 200, body: [comment] });
    await assert.rejects(host.pullRequestComments(number), /expected shape/u, JSON.stringify(comment));
  }
});

test("the crew's own login is read once from GET /user with its token, and a failed read is asked again", async (t) => {
  const { fake, host } = await setUp(t);
  const asked = (): number => fake.http.requests.filter(({ url }) => new URL(url, fake.origin).pathname === "/user").length;
  // The first try and its 3 retries all answer 503.
  for (let index = 0; index < 4; index += 1) fake.options.queued.push({ status: 503, body: { message: "Service Unavailable" } });
  await assert.rejects(host.ownLogin(), /answered 503/u);
  fake.options.queued.push({ status: 200, body: { login: "" } });
  await assert.rejects(host.ownLogin(), /expected shape/u);
  assert.equal(await host.ownLogin(), "crew-bot");
  fake.options.login = "renamed";
  assert.equal(await host.ownLogin(), "crew-bot", "kept for the run");
  assert.equal(asked(), 6);
  const { host: refused } = await setUp(t, "a-wrong-token");
  await assert.rejects(refused.ownLogin(), CredentialError);
});

test("opening a pull request that already exists finds the existing one", async (t) => {
  const { fake, host, context } = await setUp(t);
  const sha = await fake.commit("the candidate");
  await host.push({ context, branch: BRANCH, sha });
  const first = await host.openPullRequest({ branch: BRANCH, title: "fix [key]", body: "" });
  assert.deepEqual(await host.openPullRequest({ branch: BRANCH, title: "fix [key]", body: "" }), first);
  assert.equal(fake.pulls.length, 1);
});

test("GitHub is reached only at its own hosts", () => {
  const options = { clock: new ManualClock(), signal: new AbortController().signal, mask: createMask() };
  const settings = { repo: REPO, token: TEST_TOKEN, mainBranch: MAIN, git: GIT };
  assert.throws(() => new GitHub({ ...options, settings: { ...settings, apiOrigin: "https://evil.example" } }), /only reached/);
  assert.throws(() => new GitHub({ ...options, settings: { ...settings, apiOrigin: "http://evil.example:80", allowPlainHttp: true } }), /only reached/);
  assert.equal(new GitHub({ ...options, settings }).http.origin, "https://api.github.com");
  assert.equal(gitRemoteInvocation({ repo: REPO }, TEST_TOKEN).url, `https://github.com/${REPO}.git`);
});
