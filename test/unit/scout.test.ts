import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FileAgentMailboxStore } from "@future-agi/omega-core";
import { stateFiles } from "../../src/crew.js";
import { mailboxSession } from "../../src/omega/mailbox.js";
import { nightThread } from "../../src/omega/services.js";
import { StopControl } from "../../src/process/stop-control.js";
import { sha256 } from "../../src/util/hash.js";
import { commitId, type FakeWorld } from "../fakes/world.js";
import { FAST_LIMITS, issue, TestNight } from "../support/night.js";
import { waitUntil } from "../support/wait.js";

const MINUTE = 60_000;

/** Moves main on by a commit that SonarQube has not analysed yet. */
function moveMain(world: FakeWorld, file: string, content: string): string {
  const before = world.state.mainSha;
  world.change(({ commits, mainSha }) => {
    const files = { ...commits[mainSha], [file]: content };
    const sha = commitId(files, mainSha);
    return { commits: { ...commits, [sha]: files }, mainSha: sha };
  });
  return before;
}

const keysOf = (night: TestNight): { issue: string; hash: string }[] =>
  night.withStore((store) => store.jobs.all().map(({ issueKey, fileHash }) => ({ issue: issueKey, hash: fileHash })));

test("an analysis of an old commit is waited for, and the analysis of main's head is used", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  moveMain(night.world, "library/other.py", "x = 1\n");
  night.world.change(() => ({ analysisLag: 2 }));
  // The polls skip ahead, so a deadline of ten minutes passes in moments when nothing comes.
  await night.run({ limits: { ...FAST_LIMITS, gateTimeoutMs: 10 * 60_000, gatePollMs: 60_000 } });

  const lines = night.events();
  const scouted = lines.findIndex(({ event, data }) => event === "step.done" && data?.["step"] === "scout");
  const [waiting, ...more] = lines.slice(0, scouted).filter(({ event }) => event === "scout.waiting");
  assert.equal(more.length, 0, "the wait of round 1 is written once");
  assert.notEqual(waiting?.data?.["analysed"], waiting?.data?.["head"]);
  assert.deepEqual(night.events("scout.stale"), []);
  const head = night.world.files(String(waiting?.data?.["head"]));
  assert.deepEqual(keysOf(night), [{ issue: "AZ-1", hash: sha256(head["library/module_1.py"] ?? "") }]);
  assert.equal(night.jobs()[0]?.state, "MERGED");
});

test("after the gate deadline only files that are the same in the analysed commit and on main are planned", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  const analysed = moveMain(night.world, "library/module_2.py", "changed = 2\n");
  night.world.change(() => ({ analysisLag: 1_000 }));
  await night.run();

  const [stale] = night.events("scout.stale");
  assert.deepEqual(
    [stale?.data?.["analysed"], stale?.data?.["kept"], stale?.data?.["dropped"]],
    [analysed, 1, 1],
  );
  const atAnalysis = night.world.files(analysed)["library/module_1.py"] ?? "";
  assert.deepEqual(keysOf(night)[0], { issue: "AZ-1", hash: sha256(atAnalysis) });
  assert.ok(keysOf(night).every(({ issue }) => issue === "AZ-1"), "the issue in the changed file is never planned");
  assert.ok(night.events("scout.waiting").length >= 1);
});

/** SonarQube gives no list of issues for `scoutTries` scout tries, each of which asks three times, and then answers. */
function failScoutTries(night: TestNight, scoutTries: number, onCall: (call: number) => Promise<void> = async () => undefined): void {
  const { issues } = night.adapters;
  let calls = 0;
  const openIssues: typeof issues.openIssues = async () => {
    calls += 1;
    await onCall(calls);
    if (calls <= scoutTries * FAST_LIMITS.adapterTries) throw new Error("503 Service Unavailable");
    return issues.openIssues();
  };
  night.adapters = { ...night.adapters, issues: { ...issues, openIssues } };
}

/** The minutes from each `scout.wait` line to the next try it names. */
const waitMinutes = (night: TestNight): number[] =>
  night.events("scout.wait").map(({ time, data }) => Math.round((Date.parse(String(data?.["until"])) - Date.parse(time)) / MINUTE));

const runId = (night: TestNight): string => String(night.events()[0]?.run_id);

test("a scout with no answer waits 1, 2, 4, 8 and 15 minutes, then the night carries on into the next round", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  failScoutTries(night, 5);
  assert.equal(await night.run(), "window_closed");

  assert.deepEqual(waitMinutes(night), [1, 2, 4, 8, 15]);
  const waits = night.events("scout.wait");
  assert.deepEqual(waits.map(({ data }) => data?.["try"]), [1, 2, 3, 4, 5]);
  assert.ok(waits.every(({ agent, data }) => agent === "scout" && data?.["round"] === 1 && data["what"] === "the open issues"));
  assert.match(String(waits[0]?.data?.["error"]), /No usable answer about the open issues: 503/);
  assert.match(String(waits[0]?.result), /^no answer about the open issues, the next try is at \d{4}-/);
  assert.ok(night.events("round.start").some(({ data }) => data?.["round"] === 2), "round 2 starts");
  assert.ok(night.events("round.end").some(({ data }) => data?.["round"] === 1), "round 1 ends");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  assert.match(night.report(), /waited for SonarQube or GitHub to answer the scout or plan 30 min/);
});

test("waits past the step lease take a fresh lease, and the scout step completes and is acknowledged once", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  failScoutTries(night, 6);
  assert.equal(await night.run(), "window_closed");

  assert.deepEqual(waitMinutes(night), [1, 2, 4, 8, 15, 15]);
  const lease = FAST_LIMITS.stepTimeoutMs + FAST_LIMITS.leaseMarginMs;
  assert.ok(45 * MINUTE > lease, "the waits add up past the lease");
  const scouted = night.events("step.done").filter(({ data }) => data?.["step"] === "scout" && data["round"] === 1);
  assert.equal(scouted.length, 1);
  assert.deepEqual(night.events("crew.incident"), []);
  assert.ok(night.events().every(({ result, data }) => !/could not claim/.test(`${result} ${JSON.stringify(data)}`)));

  const thread = nightThread(runId(night), 1);
  const acked = night.withStore((store) => store.deliveries.openOnes().filter((delivery) => delivery.thread === thread));
  assert.deepEqual(acked, [], "no message of round 1 is left open");
  const mailbox = new FileAgentMailboxStore(stateFiles(night.folders.state).mailbox);
  const { deliveries } = await mailbox.snapshot(mailboxSession(thread));
  const scoutMessages = deliveries.filter(({ message }) => (message.content as { step?: string }).step === "scout");
  assert.deepEqual(scoutMessages.map(({ status, attempts }) => [status, attempts]), [["acknowledged", 2]]);
});

test("a stop asked while the scout waits for an answer ends the night as an operator stop", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const stop = new StopControl();
  failScoutTries(night, 100, async (call) => {
    if (call !== 4) return;
    writeFileSync(join(night.folders.state, "STOP"), "");
    await waitUntil("the kill switch is seen", () => stop.drain.aborted);
  });
  assert.equal(await night.run({ stop }), "operator_stop");

  assert.deepEqual(waitMinutes(night), [1]);
  const [start] = night.events();
  const [stopped] = night.events("crew.stop");
  assert.ok(Date.parse(String(stopped?.time)) - Date.parse(String(start?.time)) < 10 * MINUTE, "well before the window ends");
  assert.deepEqual(night.events("crew.stop").map(({ data }) => data?.["exit"]), [0]);
});

/**
 * The fetches of main in each scout: from its last read of the open issues to its count of them, the window in which
 * the scout hashes the files.
 */
function countFetchesPerScout(night: TestNight): number[] {
  const { issues, gate } = night.adapters;
  const fetches = (): number => night.world.calls("fetch_main").length;
  const perScout: number[] = [];
  let since: number | undefined;
  const openIssues: typeof issues.openIssues = async () => {
    since = fetches();
    return issues.openIssues();
  };
  const countOpenIssues: typeof gate.countOpenIssues = async () => {
    if (since !== undefined) perScout.push(fetches() - since);
    since = undefined;
    return gate.countOpenIssues();
  };
  night.adapters = { ...night.adapters, issues: { ...issues, openIssues }, gate: { ...gate, countOpenIssues } };
  return perScout;
}

test("a scout of three issues on main's head fetches main once", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {}, 3: {} });
  const perScout = countFetchesPerScout(night);
  assert.equal(await night.run(), "window_closed");
  assert.ok(perScout.length > 0);
  assert.deepEqual(perScout, perScout.map(() => 1), "one fetch per scout, never one per issue");
  assert.equal(keysOf(night).length, 3, "every issue was hashed and planned");
  for (const { issue, hash } of keysOf(night)) {
    const file = `library/module_${issue.slice("AZ-".length)}.py`;
    assert.equal(hash, sha256(`unused = 1\nprint("${file}")\n`), issue);
  }
});

test("after the gate deadline the stale path also fetches main once per scout", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {} });
  moveMain(night.world, "library/module_2.py", "changed = 2\n");
  night.world.change(() => ({ analysisLag: 1_000 }));
  const perScout = countFetchesPerScout(night);
  await night.run();
  const [stale] = night.events("scout.stale");
  assert.deepEqual([stale?.data?.["kept"], stale?.data?.["dropped"]], [1, 1]);
  assert.equal(perScout[0], 1, "one fetch for two issues");
  assert.deepEqual(perScout, perScout.map(() => 1));
});

/** A file whose changes are pr-only, so its job opens a pull request and ends held for a person. */
const PR_ONLY_FILE = "library/settings_1.txt";

/** Another merge changes the file the issue is in, and the issue stays open: the scout finds it with a new file hash. */
function changeFileOnMain(night: TestNight, file: string, line: string): void {
  night.world.commitOnMain((files) => ({ ...files, [file]: `${files[file] ?? ""}${line}\n` }));
}

/** The lines of the latest night only. */
const lastNight = (night: TestNight, name: string) => {
  const runs = night.events("crew.start").map(({ run_id }) => run_id);
  const last = runs.at(-1);
  return night.events(name).filter(({ run_id }) => run_id === last);
};

const jobStates = (night: TestNight): string[] => night.withStore((store) => store.jobs.ofIssue("AZ-1").map(({ state }) => state));

test("a held job's issue found again with a changed file gets no new job and one scout.known line per scout", async (t) => {
  const night = TestNight.with(t, { 1: { file: PR_ONLY_FILE } });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(jobStates(night), ["HELD_FOR_PERSON"]);
  const held = night.withStore((store) => store.jobs.all()[0]);
  changeFileOnMain(night, PR_ONLY_FILE, "# another merge");

  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(jobStates(night), ["HELD_FOR_PERSON"], "no second job, so no second pull request");
  assert.equal(night.world.state.pullRequests.length, 1);
  const known = lastNight(night, "scout.known");
  const scouts = lastNight(night, "step.done").filter(({ data }) => data?.["step"] === "scout");
  assert.equal(known.length, scouts.length, "one line for each scout of the night");
  assert.deepEqual(known.filter(({ data }) => data?.["round"] === 1).length, 1);
  const [first] = known;
  assert.deepEqual(
    [first?.data?.["issue"], first?.data?.["job"], first?.data?.["pr"], first?.data?.["state"], first?.data?.["github"]],
    ["AZ-1", held?.key, 1, "HELD_FOR_PERSON", "open"],
  );
  assert.match(String(first?.result), /^issue AZ-1 already has pull request 1 \(job AZ-1\.[^ ]+, HELD_FOR_PERSON\), no new job$/);
  assert.ok(scouts.every(({ data }) => data?.["already_has_pr"] === 1), "each round counts it");
});

test("a held job whose pull request was closed without a merge lets a new job start for the issue", async (t) => {
  const night = TestNight.with(t, { 1: { file: PR_ONLY_FILE } });
  assert.equal(await night.run(), "window_closed");
  night.world.change(({ pullRequests }) => ({ pullRequests: pullRequests.map((item) => ({ ...item, status: "closed" })) }));
  changeFileOnMain(night, PR_ONLY_FILE, "# another merge");

  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(jobStates(night).sort((a, b) => (a < b ? -1 : Number(a > b))), ["HELD_FOR_PERSON", "HELD_FOR_PERSON"], "the new job opened pull request 2");
  assert.deepEqual(night.world.state.pullRequests.map(({ number, status }) => [number, status]), [[1, "closed"], [2, "open"]]);
  assert.deepEqual(lastNight(night, "scout.known").filter(({ data }) => data?.["round"] === 1), []);
});

test("an issue still listed after its job merged less than a day ago gets no new job", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(jobStates(night), ["MERGED"]);
  // SonarQube still lists the fixed issue until its next analysis, and another merge changed its file.
  night.world.change(({ issues }) => ({ issues: [...issues, { ...issue(1) }] }));
  changeFileOnMain(night, "library/module_1.py", "# another merge");
  const { codeHost } = night.adapters;
  let asked = 0;
  const pullRequest: typeof codeHost.pullRequest = async (number) => {
    asked += 1;
    return codeHost.pullRequest(number);
  };
  night.adapters = { ...night.adapters, codeHost: Object.assign(Object.create(codeHost) as typeof codeHost, { pullRequest }) };

  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(jobStates(night), ["MERGED"]);
  const [first] = lastNight(night, "scout.known");
  assert.deepEqual([first?.data?.["state"], first?.data?.["pr"], first?.data?.["github"]], ["MERGED", 1, undefined], "the store decides, GitHub is not asked");
  assert.equal(asked, 0);
});

test("when GitHub gives no answer about a held job's pull request, no duplicate job is made", async (t) => {
  const night = TestNight.with(t, { 1: { file: PR_ONLY_FILE } });
  assert.equal(await night.run(), "window_closed");
  changeFileOnMain(night, PR_ONLY_FILE, "# another merge");
  const { codeHost } = night.adapters;
  const pullRequest: typeof codeHost.pullRequest = async () => {
    throw new Error("502 Bad Gateway");
  };
  night.adapters = { ...night.adapters, codeHost: Object.assign(Object.create(codeHost) as typeof codeHost, { pullRequest }) };

  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(jobStates(night), ["HELD_FOR_PERSON"]);
  assert.equal(night.world.state.pullRequests.length, 1);
  const [first] = lastNight(night, "scout.known");
  assert.deepEqual([first?.data?.["pr"], first?.data?.["github"]], [1, "no_answer"]);
});

test("issues without a line are left out, and the log says how many", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { issues } = night.adapters;
  const openIssues: typeof issues.openIssues = async () => ({ ...(await issues.openIssues()), skipped: 3 });
  night.adapters = { ...night.adapters, issues: { ...issues, openIssues } };
  assert.equal(await night.run(), "window_closed");
  const skipped = night.events("scout.skipped");
  assert.ok(skipped.length > 0);
  assert.ok(skipped.every(({ data }) => data?.["skipped"] === 3));
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
});
