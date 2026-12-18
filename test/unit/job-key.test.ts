import assert from "node:assert/strict";
import { test } from "node:test";
import { branchName, jobKey, pullRequestTitle } from "../../src/domain/job-key.js";
import { sha256 } from "../../src/util/hash.js";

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

test("the branch name is safe for git, and the title carries the key", () => {
  const key = jobKey({ issueKey: "../x y~^:?*[\\", rule: "r..lock", fileHash });
  assert.match(branchName(key, 2), /^nightcrew\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[0-9a-f]{64}\/attempt-2$/);
  assert.notEqual(branchName(key, 1), branchName(key, 2));
  for (const number of [0, -1, 1.5]) assert.throws(() => branchName(key, number), /starts at 1/);
  assert.ok(pullRequestTitle("python:S1481", key).includes(key));
});

test("an empty part or a wrong hash is refused", () => {
  assert.throws(() => jobKey({ issueKey: "", rule: "r", fileHash }), /empty/);
  assert.throws(() => jobKey({ issueKey: "a", rule: "r", fileHash: "abc" }), /sha256/);
});
