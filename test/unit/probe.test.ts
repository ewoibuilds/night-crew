import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createMask } from "../../src/runlog/mask.js";
import { Probe } from "../../src/probe/probe.js";
import { FakeGitHub, git, MAIN, READ_ONLY_TOKEN, REPO } from "../fakes/github-server.js";
import { FakeSlack, sectionOf, type Received } from "../fakes/slack-server.js";
import { FakeSonar, PROJECT } from "../fakes/sonar-server.js";
import { ManualClock } from "../support/clock.js";
import { TEST_TOKEN } from "../support/fake-http.js";
import { GIT, recordingGit } from "../support/git.js";

async function setUp(t: TestContext, githubToken = TEST_TOKEN, gitProgram = GIT) {
  const sonar = await FakeSonar.start(t);
  const github = await FakeGitHub.start(t);
  const slack = await FakeSlack.start(t);
  const probe = (): Probe =>
    new Probe({
      settings: {
        sonar: { url: sonar.origin, project: PROJECT, token: TEST_TOKEN },
        github: { repo: REPO, token: githubToken, mainBranch: MAIN, git: gitProgram, apiOrigin: github.origin, gitOrigin: github.origin, allowPlainHttp: true },
        slack: { webhooks: slack.webhooks(), allowPlainHttp: true, timeoutMs: 2_000 },
      },
      clock: new ManualClock(),
      signal: new AbortController().signal,
      mask: createMask(),
      timeoutMs: 5_000,
    });
  const refs = (): Promise<string> => git(github.bare, "for-each-ref", "--format=%(refname) %(objectname)");
  return { sonar, github, slack, probe, refs };
}

const NOTHING: Received = { route: "", body: { text: "", blocks: [] } };

const line = (lines: readonly string[], check: string): string => lines.find((text) => text.slice(7).startsWith(`${check}:`)) ?? "";

test("the probe only reads, sends one probe message, and prints what it found", async (t) => {
  const { sonar, github, slack, probe, refs } = await setUp(t);
  const before = await refs();
  const { lines, exitCode } = await probe().run();
  assert.equal(exitCode, 0, lines.join("\n"));
  assert.match(line(lines, "SonarQube"), /^OK {5}SonarQube: main was analysed at main-1, and its gate is OK$/u);
  assert.match(line(lines, "Open issues"), /0 open issues on main/u);
  assert.match(line(lines, "Main head"), new RegExp(`${MAIN} is at ${(await github.head(MAIN)) ?? "?"}`, "u"));
  assert.match(line(lines, "Login"), /the token belongs to crew-bot/u);
  assert.match(line(lines, "Token scopes"), /^OK/u);
  assert.match(line(lines, "Permission"), /crew-bot has the role write/u);
  assert.match(line(lines, "Admin reads"), /^OK {5}Admin reads: hooks and deploy keys are refused$/u);
  assert.match(line(lines, "Actions secrets"), /^OK {5}Actions secrets: the fork holds no Actions secrets$/u);
  assert.match(line(lines, "Receive-pack"), /dry run to nightcrew\/probe-[0-9a-f]{8}, nothing sent/u);
  assert.match(line(lines, "Slack"), /^OK/u);
  assert.equal(lines.at(-1), "All 10 checks passed.");

  assert.equal(await refs(), before, "no ref of the fork changed");
  assert.ok(sonar.http.requests.every(({ method }) => method === "GET"));
  const rest = github.http.requests.filter(({ url }) => !url.startsWith(`/${REPO}.git/`));
  assert.ok(rest.every(({ method }) => method === "GET"), "GitHub is only read");
  const gitRequests = github.http.requests.filter(({ url }) => url.startsWith(`/${REPO}.git/`));
  assert.ok(gitRequests.some(({ url }) => url.endsWith("info/refs?service=git-receive-pack")));
  assert.ok(gitRequests.every(({ method }) => method === "GET"), "the dry run sends no pack");
  assert.deepEqual(slack.received().map(({ route, body }) => [route, body.text]), [["report", ":white_check_mark: Ewoibuilds Night Crew probe: All 10 checks passed"]]);
  const [message] = slack.received();
  assert.equal(message?.body.attachments?.[0]?.color, "#2EB67D");
  const checks = sectionOf(message ?? NOTHING).split("\n");
  assert.equal(checks.length, 10, "one line per check, the Slack check too");
  assert.match(checks[0] ?? "", /^:white_check_mark: \*SonarQube\* {2}main was analysed at main-1, and its gate is OK$/u);
  assert.equal(checks[9], ":white_check_mark: *Slack*  this message reached the report route");
  assert.ok(JSON.stringify(message?.body).includes("All 10 checks passed"));
  assert.ok(lines.every((text) => !text.includes(TEST_TOKEN)));
});

for (const [name, change, check, text] of [
  ["scopes beyond repo", (fake: FakeGitHub) => (fake.options.scopes = "repo, workflow"), "Token scopes", /only repo is allowed/u],
  ["an admin: scope", (fake: FakeGitHub) => (fake.options.scopes = "repo, admin:org"), "Token scopes", /only repo is allowed/u],
  ["the maintain role", (fake: FakeGitHub) => (fake.options.role = "maintain"), "Permission", /only write is allowed/u],
  ["the admin role", (fake: FakeGitHub) => (fake.options.role = "admin"), "Permission", /only write is allowed/u],
  [
    "readable hooks and deploy keys",
    (fake: FakeGitHub) => (fake.options.adminReadable = true),
    "Admin reads",
    new RegExp(`admin reads are allowed: /repos/${REPO}/hooks answered 200, /repos/${REPO}/keys answered 200$`, "u"),
  ],
  [
    "an Actions secret on the fork",
    (fake: FakeGitHub) => (fake.options.actionsSecrets = ["SONAR_TOKEN"]),
    "Actions secrets",
    /: the fork holds 1 Actions secrets; its workflow needs none, and a write account can overwrite them$/u,
  ],
] as const) {
  test(`the probe fails loudly with ${name}`, async (t) => {
    const { github, probe, slack } = await setUp(t);
    change(github);
    const { lines, exitCode } = await probe().run();
    assert.equal(exitCode, 1);
    assert.match(line(lines, check), /^FAILED /u);
    assert.match(line(lines, check), text);
    assert.match(lines.at(-1) ?? "", new RegExp(`^FAILED: 1 of 10 checks: ${check}\\.$`, "u"));
    const [message] = slack.received();
    assert.equal(message?.body.text, ":rotating_light: Ewoibuilds Night Crew probe: 1 of 10 checks failed", "a credential or permission check failed");
    assert.equal(message?.body.attachments?.[0]?.color, "#E01E5A");
    assert.match(sectionOf(message ?? NOTHING), new RegExp(`^:x: \\*${check}\\* {2}`, "mu"));
    assert.ok(JSON.stringify(message?.body).includes(`1 of 10 checks failed: ${check}`));
  });
}

test("an Actions secrets answer of an unknown shape is a failed check, never a pass", async (t) => {
  for (const body of [{ total_count: 0 }, { total_count: 0, secrets: [{ name: "X" }] }, { total_count: -1, secrets: [] }, []]) {
    const { github, probe } = await setUp(t);
    github.options.actionsSecretsBody = body;
    const { lines, exitCode } = await probe().run();
    assert.equal(exitCode, 1, JSON.stringify(body));
    assert.match(line(lines, "Actions secrets"), /^FAILED Actions secrets: no answer: .*does not have the expected shape/u, JSON.stringify(body));
    assert.equal(lines.at(-1), "FAILED: 1 of 10 checks: Actions secrets.");
  }
});

test("the probe runs the configured git, by the path NIGHTCREW_GIT names, for every git step", async (t) => {
  const recording = recordingGit(t);
  const { probe, refs } = await setUp(t, TEST_TOKEN, recording.path);
  const before = await refs();
  const { lines, exitCode } = await probe().run();
  assert.equal(exitCode, 0, lines.join("\n"));
  assert.match(line(lines, "Receive-pack"), /^OK/u);
  const calls = recording.calls();
  assert.equal(calls.length, 3, calls.join("\n"));
  for (const call of calls) assert.ok(call.startsWith(`${recording.path} `), call);
  assert.match(calls[0] ?? "", / init -q$/u);
  assert.match(calls[1] ?? "", / commit -q --allow-empty -m probe$/u);
  assert.match(calls[2] ?? "", / push --dry-run --porcelain /u);
  assert.equal(await refs(), before);
});

test("a token that git may not push with fails the receive-pack check, and nothing is pushed", async (t) => {
  const { probe, refs } = await setUp(t, READ_ONLY_TOKEN);
  const before = await refs();
  const { lines, exitCode } = await probe().run();
  assert.equal(exitCode, 1);
  assert.match(line(lines, "Receive-pack"), /^FAILED Receive-pack: .*refused NIGHTCREW_GITHUB_TOKEN \(git push --dry-run/u);
  assert.match(line(lines, "Actions secrets"), new RegExp(`^FAILED Actions secrets: /repos/${REPO}/actions/secrets answered 403, so the fork's Actions secrets cannot be counted$`, "u"));
  assert.equal(lines.at(-1), "FAILED: 2 of 10 checks: Actions secrets, Receive-pack.");
  assert.equal(await refs(), before);
});

test("a wrong token is a failed check for each GitHub read, never a thrown error", async (t) => {
  const { probe } = await setUp(t, "not-the-right-token-for-tests");
  const { lines, exitCode } = await probe().run();
  assert.equal(exitCode, 1);
  for (const check of ["Main head", "Login", "Admin reads", "Actions secrets", "Receive-pack"]) assert.match(line(lines, check), /^FAILED .*refused NIGHTCREW_GITHUB_TOKEN/u, check);
  assert.match(line(lines, "SonarQube"), /^OK/u);
  assert.match(line(lines, "Slack"), /^OK/u, "the owner still hears about it");
  assert.ok(lines.every((text) => !text.includes("not-the-right-token-for-tests")));
});
