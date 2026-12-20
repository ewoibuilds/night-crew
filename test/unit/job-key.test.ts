import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { branchName, coverByState, fixCommitMessage, jobKey, MAX_TITLE_CHARS, MERGED_COVER_MS, pullRequestTitle } from "../../src/domain/job-key.js";
import { sha256 } from "../../src/util/hash.js";
import { GIT } from "../support/git.js";

const fileHash = sha256("file");

test("the same issue, rule and file content give the same key", () => {
  const parts = { issueKey: "AZ-1", rule: "python:S1481", fileHash };
  assert.equal(jobKey(parts), jobKey({ ...parts }));
  assert.equal(jobKey(parts), `AZ-1.python_3a_S1481.${fileHash}`);
});

test("changing any part changes the key", () => {
  const parts = { issueKey: "AZ-1", rule: "python:S1481", fileHash };
  const keys = [
    jobKey(parts),
    jobKey({ ...parts, issueKey: "AZ-2" }),
    jobKey({ ...parts, rule: "python:S1172" }),
    jobKey({ ...parts, fileHash: sha256("other") }),
  ];
  assert.equal(new Set(keys).size, keys.length);
});

test("parts that differ only in special characters do not collide", () => {
  const key = (issueKey: string, rule: string): string => jobKey({ issueKey, rule, fileHash });
  const keys = [key("a.b", "c"), key("a", "b.c"), key("a_2e_b", "c"), key("a/b", "c"), key("a b", "c")];
  assert.equal(new Set(keys).size, keys.length);
});

test("the branch name is safe for git", () => {
  const key = jobKey({ issueKey: "../x y~^:?*[\\", rule: "r..lock", fileHash });
  assert.match(branchName(key, 2), /^nightcrew\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[0-9a-f]{64}\/attempt-2$/);
  assert.notEqual(branchName(key, 1), branchName(key, 2));
  for (const number of [0, -1, 1.5]) assert.throws(() => branchName(key, number), /starts at 1/);
});

test("the title names the rule and the file, and leaves the job key out", () => {
  const title = pullRequestTitle("python:S1192", "arrow/locales.py");
  assert.equal(title, "fix(sonar): python:S1192 in arrow/locales.py");
  assert.ok(!title.includes("["), title);
  assert.equal(pullRequestTitle("python:S1192", "a\nb.py"), "fix(sonar): python:S1192 in a b.py", "a title is one line");
});

test("a long path is shortened from the left with .../, so the title stays within 72 characters", () => {
  const file = "arrow/very/deeply/nested/package/with/many/folders/inside/it/locales.py";
  const title = pullRequestTitle("python:S1192", file);
  assert.ok([...title].length <= MAX_TITLE_CHARS, title);
  assert.match(title, /^fix\(sonar\): python:S1192 in \.\.\.\/[a-z/]+\/locales\.py$/u);
  assert.ok(file.endsWith(title.slice(title.indexOf(".../") + 4)), "whole parts from the end of the path");
  const long = `folder/${"x".repeat(100)}.py`;
  const cut = pullRequestTitle("python:S1192", long);
  assert.equal([...cut].length, MAX_TITLE_CHARS, cut);
  assert.ok(cut.endsWith("xxx.py") && cut.includes(" in .../"), cut);
  assert.ok([...pullRequestTitle("r".repeat(100), "a.py")].length <= MAX_TITLE_CHARS);
});

test("the Fixer's commit has the title as its subject and the job key in a plain sentence, not a trailer", () => {
  const key = jobKey({ issueKey: "AZ-1", rule: "python:S1192", fileHash });
  const message = fixCommitMessage("python:S1192", "arrow/locales.py", key);
  assert.equal(message, `fix(sonar): python:S1192 in arrow/locales.py\n\nCrew job key ${key}.`);
  assert.equal(execFileSync(GIT, ["interpret-trailers", "--parse"], { input: `${message}\n`, encoding: "utf8" }), "", "git finds no trailer");
});

test("an open or recently merged pull request covers its issue, and only a held one needs GitHub to tell", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  const ago = (ms: number): string => new Date(now.getTime() - ms).toISOString();
  const cover = (state: string, prNumber: number | null, updatedAt?: string) => coverByState({ state, prNumber }, updatedAt, now);
  assert.equal(cover("PR_OPEN", 25), "covered");
  assert.equal(cover("HELD_FOR_PERSON", 25), "ask");
  assert.equal(cover("HELD_FOR_PERSON", null), "covered", "without a number nothing can be asked, so no duplicate");
  assert.equal(cover("MERGED", 25, ago(MERGED_COVER_MS - 1)), "covered");
  assert.equal(cover("MERGED", 25, ago(MERGED_COVER_MS)), "none", "a day after the merge the issue may be tried again");
  for (const state of ["DISCOVERED", "PLANNED", "PARKED", "SUPERSEDED", "SKIPPED", "QUARANTINED", "GATE_OK"]) {
    assert.equal(cover(state, null, ago(0)), "none", state);
  }
});

test("an empty part or a wrong hash is refused", () => {
  assert.throws(() => jobKey({ issueKey: "", rule: "r", fileHash }), /empty/);
  assert.throws(() => jobKey({ issueKey: "a", rule: "r", fileHash: "abc" }), /sha256/);
});
