import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CredentialError, NoAnswerError } from "../../src/adapters/ask.js";
import { SonarQube } from "../../src/adapters/sonarqube.js";
import { createMask } from "../../src/runlog/mask.js";
import { ANALYSIS_DATE, FakeSonar, PROJECT, SONAR_MAIN, sonarIssue } from "../fakes/sonar-server.js";
import { ManualClock } from "../support/clock.js";
import { FakeHttp, TEST_TOKEN } from "../support/fake-http.js";
import { TestNight } from "../support/night.js";

async function setUp(t: TestContext, token = TEST_TOKEN, origin?: string): Promise<{ fake: FakeSonar; sonar: SonarQube }> {
  const fake = await FakeSonar.start(t);
  const sonar = new SonarQube({
    settings: { url: origin ?? fake.origin, project: PROJECT, token },
    clock: new ManualClock(),
    signal: new AbortController().signal,
    mask: createMask(),
    timeoutMs: 2_000,
  });
  return { fake, sonar };
}

const issuePages = (fake: FakeSonar): string[] =>
  fake.http.to("/api/issues/search").map(({ url }) => new URL(url, fake.origin).searchParams.get("p") ?? "");

test("the open issues are read from every page, with the analysed commit", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.issues = Array.from({ length: 1_203 }, (_, index) => sonarIssue(index + 1));
  fake.state.analyses[""] = ["old", "c0ffee"];
  const { commit, issues, skipped } = await sonar.openIssues();
  assert.equal(commit, "c0ffee");
  assert.equal(skipped, 0);
  assert.equal(issues.length, 1_203);
  assert.deepEqual(issues[0], {
    issueKey: "AZ-1",
    rule: "python:S1481",
    severity: "MINOR",
    file: "library/module_1.py",
    line: 1,
    message: "Remove the unused local variable.",
  });
  assert.deepEqual(issuePages(fake), ["1", "2", "3"]);
  const params = new URL(fake.http.to("/api/issues/search")[0]?.url ?? "", fake.origin).searchParams;
  assert.deepEqual([params.get("componentKeys"), params.get("resolved"), params.get("ps")], [PROJECT, "false", "500"]);
});

test("issues without a line are left out and counted", async (t) => {
  const { fake, sonar } = await setUp(t);
  const { line: _a, hash: _b, ...noLine } = sonarIssue(2);
  const { line: _c, ...alsoNoLine } = sonarIssue(3);
  fake.state.issues = [sonarIssue(1), noLine, alsoNoLine];
  const { issues, skipped } = await sonar.openIssues();
  assert.deepEqual(issues.map(({ issueKey }) => issueKey), ["AZ-1"]);
  assert.equal(skipped, 2);
});

test("a new analysis that lands while the pages are read is no answer", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.issues = Array.from({ length: 600 }, (_, index) => sonarIssue(index + 1));
  fake.intercept = ({ url }, params) => {
    if (url.startsWith("/api/issues/search") && params.get("p") === "2") fake.state.analyses[""]?.push("newer");
    return false;
  };
  await assert.rejects(sonar.openIssues(), (error: unknown) => error instanceof NoAnswerError && /landed while the issues were read/.test(error.message));
});

test("a count that changes between pages, or a list past 10,000, is no answer", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.issues = Array.from({ length: 600 }, (_, index) => sonarIssue(index + 1));
  fake.intercept = ({ url }, params) => {
    if (url.startsWith("/api/issues/search") && params.get("p") === "2") fake.state.issues.pop();
    return false;
  };
  await assert.rejects(sonar.openIssues(), (error: unknown) => error instanceof NoAnswerError && /changed while they were read/.test(error.message));
  fake.intercept = ({ url }, _params, respond) => {
    if (!url.startsWith("/api/issues/search")) return false;
    respond(200, { total: 10_001, paging: { pageIndex: 1, pageSize: 500, total: 10_001 }, issues: [] });
    return true;
  };
  await assert.rejects(sonar.openIssues(), (error: unknown) => error instanceof NoAnswerError && /only 10000 can be read/.test(error.message));
});

const BAD_ISSUES: Readonly<Record<string, unknown>> = {
  "an unknown severity": { ...sonarIssue(1), severity: "HUGE" },
  "a hash that is not text": { ...sonarIssue(1), hash: 7 },
  "no issue status": { ...sonarIssue(1), issueStatus: undefined },
  "impacts that are not a list": { ...sonarIssue(1), impacts: "LOW" },
  "a line that is not a number": { ...sonarIssue(1), line: "1" },
  "a file of another project": { ...sonarIssue(1), component: "other_project:library/module_1.py" },
};

for (const [name, issue] of Object.entries(BAD_ISSUES)) {
  test(`an issue with ${name} is no answer, never a guess`, async (t) => {
    const { fake, sonar } = await setUp(t);
    fake.intercept = ({ url }, _params, respond) => {
      if (!url.startsWith("/api/issues/search")) return false;
      respond(200, { total: 1, paging: { pageIndex: 1, pageSize: 500, total: 1 }, issues: [issue] });
      return true;
    };
    await assert.rejects(sonar.openIssues(), NoAnswerError);
  });
}

test("a gate reading is complete only for the commit the branch's newest analysis looked at", async (t) => {
  const { fake, sonar } = await setUp(t);
  const branch = "nightcrew/key/attempt-1";
  assert.equal(await sonar.read({ sha: "aaa", branch }), undefined, "a branch SonarQube does not know");
  fake.state.analyses[branch] = ["aaa"];
  fake.state.gates[branch] = { status: "OK", conditions: [] };
  assert.deepEqual(await sonar.read({ sha: "aaa", branch }), { sha: "aaa", status: "OK", complete: true, problems: [] });
  const stale = await sonar.read({ sha: "bbb", branch });
  assert.deepEqual([stale?.sha, stale?.complete], ["aaa", false], "an older commit's gate is never taken for this one");
  const params = new URL(fake.http.to("/api/qualitygates/project_status")[0]?.url ?? "", fake.origin).searchParams;
  assert.deepEqual([params.get("projectKey"), params.get("branch")], [PROJECT, branch]);
  const lists = fake.http.to("/api/project_branches/list");
  assert.equal(lists.length, 4, "once for the unknown branch, twice for the gate, once for the stale commit");
  for (const { url } of lists) assert.equal(new URL(url, fake.origin).searchParams.get("project"), PROJECT);
  assert.deepEqual(fake.http.to("/api/project_analyses/search"), [], "a short branch is never read from the analyses");
});

test("a short branch's gate reads OK when its listed commit equals the sha", async (t) => {
  const { fake, sonar } = await setUp(t);
  const branch = "nightcrew/check/attempt-1";
  const sha = "06f894e481d6e778a14d82663b2ce90b6109c484";
  fake.state.analyses[branch] = [sha];
  fake.state.gates[branch] = { status: "OK", conditions: [] };
  assert.deepEqual(await sonar.read({ sha, branch }), { sha, status: "OK", complete: true, problems: [] });
  const listed = await fetch(`${fake.origin}/api/project_branches/list?project=${PROJECT}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  const { branches } = (await listed.json()) as { branches: Record<string, unknown>[] };
  assert.deepEqual(branches.find(({ name }) => name === branch), {
    name: branch,
    isMain: false,
    type: "SHORT",
    mergeBranch: SONAR_MAIN,
    status: { qualityGateStatus: "OK", bugs: 0, vulnerabilities: 0, codeSmells: 0 },
    analysisDate: ANALYSIS_DATE,
    commit: { sha },
  });
  assert.deepEqual(branches[0], {
    name: SONAR_MAIN,
    isMain: true,
    type: "LONG",
    status: { qualityGateStatus: "OK", bugs: 0, vulnerabilities: 0, codeSmells: 0 },
    analysisDate: ANALYSIS_DATE,
    commit: { sha: "main-1" },
  });
  assert.deepEqual(fake.http.to("/api/project_analyses/search"), []);
});

test("a listed commit that differs, or a branch not listed or not analysed, gives no complete reading", async (t) => {
  const { fake, sonar } = await setUp(t);
  const branch = "nightcrew/key/attempt-1";
  fake.state.analyses[`${branch}0`] = ["aaa"];
  fake.state.gates[`${branch}0`] = { status: "OK", conditions: [] };
  fake.state.gates[branch] = { status: "OK", conditions: [] };
  assert.equal(await sonar.read({ sha: "aaa", branch }), undefined, "only the exact name counts");
  fake.state.analyses[branch] = [];
  assert.equal(await sonar.read({ sha: "aaa", branch }), undefined, "a listed branch with no analysis has no commit");
  fake.state.analyses[branch] = ["bbb"];
  assert.deepEqual(await sonar.read({ sha: "aaa", branch }), { sha: "bbb", status: "NONE", complete: false, problems: ["the newest analysis is of bbb"] });
  assert.deepEqual(fake.http.to("/api/qualitygates/project_status"), [], "no gate is read for another commit");
});

test("the fake refuses the analyses of a short branch with 400, as SonarQube Cloud does", async (t) => {
  const { fake } = await setUp(t);
  const branch = "nightcrew/check/attempt-1";
  for (const analyses of [undefined, ["aaa"]]) {
    if (analyses !== undefined) fake.state.analyses[branch] = analyses;
    const answer = await fetch(`${fake.origin}/api/project_analyses/search?project=${PROJECT}&branch=${encodeURIComponent(branch)}&ps=1`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(answer.status, 400);
    assert.deepEqual(await answer.json(), { errors: [{ msg: "Branch 'nightcrew/check/attempt-1' is not of type LONG" }] });
  }
});

const BAD_BRANCH_LISTS: Readonly<Record<string, unknown>> = {
  "no list": {},
  "a list that is not a list": { branches: "x" },
  "an entry with no name": { branches: [{ commit: { sha: "aaa" } }] },
  "a commit that is not an object": { branches: [{ name: "nightcrew/key/attempt-1", commit: "aaa" }] },
  "a sha that is not text": { branches: [{ name: "nightcrew/key/attempt-1", commit: { sha: 7 } }] },
  "the branch twice": { branches: [{ name: "nightcrew/key/attempt-1", commit: { sha: "aaa" } }, { name: "nightcrew/key/attempt-1", commit: { sha: "aaa" } }] },
};

for (const [name, body] of Object.entries(BAD_BRANCH_LISTS)) {
  test(`a branch list with ${name} is no answer, never a pass`, async (t) => {
    const { fake, sonar } = await setUp(t);
    const branch = "nightcrew/key/attempt-1";
    fake.state.gates[branch] = { status: "OK", conditions: [] };
    fake.intercept = ({ url }, _params, respond) => {
      if (!url.startsWith("/api/project_branches/list")) return false;
      respond(200, body);
      return true;
    };
    await assert.rejects(sonar.read({ sha: "aaa", branch }), NoAnswerError);
  });
}

test("a gate read while a newer analysis lands is not complete", async (t) => {
  const { fake, sonar } = await setUp(t);
  const branch = "nightcrew/key/attempt-1";
  fake.state.analyses[branch] = ["aaa"];
  fake.state.gates[branch] = { status: "OK", conditions: [] };
  fake.intercept = ({ url }) => {
    if (url.startsWith("/api/qualitygates/project_status")) fake.state.analyses[branch]?.push("bbb");
    return false;
  };
  const reading = await sonar.read({ sha: "aaa", branch });
  assert.equal(reading?.complete, false);
  assert.deepEqual(reading?.problems, ["a newer analysis of bbb landed"]);
  assert.equal(fake.http.to("/api/project_branches/list").length, 2, "the branch list is read before and after the gate");
});

test("a failed gate lists its conditions as data", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.analyses[""] = ["aaa"];
  fake.state.gates[""] = {
    status: "ERROR",
    conditions: [
      { status: "OK", metricKey: "coverage", comparator: "LT", errorThreshold: "80", actualValue: "90" },
      { status: "ERROR", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "2" },
    ],
  };
  const reading = await sonar.read({ sha: "aaa" });
  assert.equal(reading?.status, "ERROR");
  assert.deepEqual(reading?.problems, ["SonarQube: new_violations is 2 (ERROR, the limit is GT 0)"]);
  assert.equal(fake.http.to("/api/project_analyses/search").every(({ url }) => !url.includes("branch=")), true, "main is read without a branch");
});

test("main's gate is the gate of its newest analysis, whatever commit that is, with the failing conditions", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.analyses[""] = ["old", "ccc"];
  fake.state.gates[""] = {
    status: "ERROR",
    conditions: [
      { status: "OK", metricKey: "coverage", comparator: "LT", errorThreshold: "80", actualValue: "90" },
      { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "61.0" },
    ],
  };
  assert.deepEqual(await sonar.mainGate(), { sha: "ccc", status: "ERROR", complete: true, problems: ["SonarQube: new_coverage is 61.0 (ERROR, the limit is LT 80)"] });
  const params = new URL(fake.http.to("/api/qualitygates/project_status")[0]?.url ?? "", fake.origin).searchParams;
  assert.deepEqual([params.get("projectKey"), params.get("branch")], [PROJECT, null], "main is read without a branch");
  assert.equal(fake.http.to("/api/project_analyses/search").length, 2, "the newest analysis is read before and after the gate");
  delete fake.state.analyses[""];
  assert.equal(await sonar.mainGate(), undefined, "main has no analysis");
});

test("main's gate read while a newer analysis of main lands is not complete", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.analyses[""] = ["aaa"];
  fake.intercept = ({ url }) => {
    if (url.startsWith("/api/qualitygates/project_status")) fake.state.analyses[""]?.push("bbb");
    return false;
  };
  const reading = await sonar.mainGate();
  assert.deepEqual([reading?.sha, reading?.complete, reading?.problems], ["aaa", false, ["a newer analysis of bbb landed"]]);
});

test("an issue is open only while SonarQube says OPEN or CONFIRMED", async (t) => {
  const { fake, sonar } = await setUp(t);
  assert.equal(await sonar.isOpen("AZ-1"), false, "an issue SonarQube does not know");
  for (const [status, open] of [["OPEN", true], ["CONFIRMED", true], ["ACCEPTED", false], ["FIXED", false], ["FALSE_POSITIVE", false]] as const) {
    fake.state.issues = [sonarIssue(1, { issueStatus: status })];
    assert.equal(await sonar.isOpen("AZ-1"), open, status);
  }
  fake.state.issues = [sonarIssue(1, { issueStatus: "IN_SANDBOX" })];
  await assert.rejects(sonar.isOpen("AZ-1"), NoAnswerError);
  assert.equal(new URL(fake.http.requests[0]?.url ?? "", fake.origin).searchParams.get("issues"), "AZ-1");
});

test("the open issue count is the total of a search on main", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.issues = Array.from({ length: 42 }, (_, index) => sonarIssue(index + 1));
  assert.equal(await sonar.countOpenIssues(), 42);
});

const BRANCH = "nightcrew/AZ-1.k/attempt-1";
const FILE = "library/module_1.py";
const inFile = (number: number, extra: Parameters<typeof sonarIssue>[1] = {}): ReturnType<typeof sonarIssue> =>
  sonarIssue(number, { component: `${PROJECT}:${FILE}`, ...extra });

test("the new issues of a file are read from a search on that file and that branch, unresolved only", async (t) => {
  const { fake, sonar } = await setUp(t);
  // Main's issues in the same file are never new on the branch.
  fake.state.issues = [inFile(1), inFile(2)];
  const { line: _line, ...fileLevel } = inFile(5, { rule: "python:S100", message: "Rename the module." });
  fake.state.branchIssues[BRANCH] = [
    inFile(3, { rule: "python:S1481", message: "Remove the unused local variable \"x\"." }),
    inFile(4, { issueStatus: "FIXED" }),
    fileLevel,
    sonarIssue(6, { component: `${PROJECT}:library/module_6.py` }),
  ];
  assert.deepEqual(await sonar.newIssues(BRANCH, FILE), [
    { rule: "python:S1481", line: 3, message: "Remove the unused local variable \"x\"." },
    { rule: "python:S100", message: "Rename the module." },
  ]);
  const searches = fake.http.to("/api/issues/search");
  assert.equal(searches.length, 1);
  const params = new URL(searches[0]?.url ?? "", fake.origin).searchParams;
  assert.deepEqual(
    [params.get("componentKeys"), params.get("branch"), params.get("resolved"), params.get("ps"), params.get("p")],
    [`${PROJECT}:${FILE}`, BRANCH, "false", "500", "1"],
  );
  fake.state.branchIssues[BRANCH] = [];
  assert.deepEqual(await sonar.newIssues(BRANCH, FILE), [], "a branch with no new issue in the file");
});

test("the new issues of a file are read from every page", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.branchIssues[BRANCH] = Array.from({ length: 1_203 }, (_, index) => inFile(index + 1));
  const found = await sonar.newIssues(BRANCH, FILE);
  assert.equal(found.length, 1_203);
  assert.deepEqual(found.at(-1), { rule: "python:S1481", line: 1_203, message: "Remove the unused local variable." });
  assert.deepEqual(issuePages(fake), ["1", "2", "3"]);
  for (const { url } of fake.http.to("/api/issues/search")) assert.equal(new URL(url, fake.origin).searchParams.get("branch"), BRANCH);
});

test("new issues whose count changes between pages are no answer", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.state.branchIssues[BRANCH] = Array.from({ length: 600 }, (_, index) => inFile(index + 1));
  fake.intercept = ({ url }, params) => {
    if (url.startsWith("/api/issues/search") && params.get("p") === "2") fake.state.branchIssues[BRANCH]?.pop();
    return false;
  };
  await assert.rejects(sonar.newIssues(BRANCH, FILE), (error: unknown) => error instanceof NoAnswerError && /changed while they were read/.test(error.message));
});

const BAD_NEW_ISSUES: Readonly<Record<string, unknown>> = {
  "no issue list": { total: 1, paging: { pageIndex: 1, pageSize: 500, total: 1 } },
  "no total": { issues: [inFile(1)] },
  "an issue without a rule": { total: 1, paging: { pageIndex: 1, pageSize: 500, total: 1 }, issues: [{ ...inFile(1), rule: undefined }] },
  "an issue of another file": { total: 1, paging: { pageIndex: 1, pageSize: 500, total: 1 }, issues: [sonarIssue(2)] },
  "an unknown status": { total: 1, paging: { pageIndex: 1, pageSize: 500, total: 1 }, issues: [inFile(1, { issueStatus: "IN_SANDBOX" })] },
  "fewer issues than the total": { total: 2, paging: { pageIndex: 1, pageSize: 500, total: 2 }, issues: [inFile(1)] },
  "text that is not JSON": "<html>maintenance</html>",
};

for (const [name, body] of Object.entries(BAD_NEW_ISSUES)) {
  test(`a new-issue answer with ${name} is no answer, never an empty list`, async (t) => {
    const { fake, sonar } = await setUp(t);
    fake.intercept = ({ url }, _params, respond) => {
      if (!url.startsWith("/api/issues/search")) return false;
      respond(200, body);
      return true;
    };
    await assert.rejects(sonar.newIssues(BRANCH, FILE), NoAnswerError);
  });
}

test("a refused new-issue search is no answer, and a refused token is a credential error", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.intercept = (_request, _params, respond) => {
    respond(404, { errors: [{ msg: "Component not found" }] });
    return true;
  };
  await assert.rejects(sonar.newIssues(BRANCH, FILE), (error: unknown) => error instanceof NoAnswerError && /answered 404/.test(error.message));
  const refused = await setUp(t, "not-the-right-token-for-tests");
  await assert.rejects(refused.sonar.newIssues(BRANCH, FILE), CredentialError);
});

test("a 5xx is no answer", async (t) => {
  const { fake, sonar } = await setUp(t);
  fake.intercept = (_request, _params, respond) => {
    respond(503, { errors: [{ msg: "maintenance" }] });
    return true;
  };
  await assert.rejects(sonar.openIssues(), NoAnswerError);
  await assert.rejects(sonar.read({ sha: "a" }), NoAnswerError);
  await assert.rejects(sonar.read({ sha: "a", branch: "nightcrew/key/attempt-1" }), NoAnswerError);
  await assert.rejects(sonar.newIssues("nightcrew/key/attempt-1", "library/module_1.py"), NoAnswerError);
});

test("a redirect to another host is refused", async (t) => {
  const other = await FakeHttp.start(t, (_request, response) => {
    response.writeHead(200);
    response.end("{}");
  });
  const { fake, sonar } = await setUp(t);
  fake.intercept = (_request, _params, respond) => {
    respond(302, {}, { Location: `${other.origin}/api/issues/search` });
    return true;
  };
  await assert.rejects(sonar.countOpenIssues(), (error: unknown) => error instanceof NoAnswerError && /another host/.test(error.message));
  assert.equal(other.requests.length, 0);
});

test("a refused token is a credential error after one request", async (t) => {
  const { fake, sonar } = await setUp(t, "not-the-right-token-for-tests");
  const error = await sonar.openIssues().catch((caught: unknown) => caught);
  assert.ok(error instanceof CredentialError);
  assert.match(error.message, /refused NIGHTCREW_SONAR_TOKEN/);
  assert.equal(fake.http.requests.length, 1);
});

test("a night whose SonarQube token is refused ends as fatal and says so as critical", async (t) => {
  const { fake, sonar } = await setUp(t, "not-the-right-token-for-tests");
  const night = TestNight.with(t, { 1: {} });
  night.adapters = { ...night.adapters, issues: sonar };
  assert.equal(await night.run(), "fatal");
  assert.equal(fake.http.requests.length, 1);
  const [stop] = night.events("crew.stop");
  assert.deepEqual([stop?.result, stop?.critical], ["fatal", true]);
  assert.match(String(stop?.data?.["note"]), /refused NIGHTCREW_SONAR_TOKEN/);
  assert.deepEqual(night.events("crew.incident"), []);
  assert.deepEqual(night.jobs(), []);
  const day = join(night.folders.runs, night.events()[0]?.time.slice(0, 10) ?? "");
  for (const name of readdirSync(day)) assert.ok(!readFileSync(join(day, name), "utf8").includes("not-the-right-token-for-tests"), name);
});
