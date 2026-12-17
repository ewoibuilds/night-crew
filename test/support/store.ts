import { join } from "node:path";
import type { TestContext } from "node:test";
import { jobKey } from "../../src/domain/job-key.js";
import type { IssueFacts } from "../../src/store/jobs.js";
import { CrewStore } from "../../src/store/store.js";
import { sha256 } from "../../src/util/hash.js";
import { tempFolder } from "./files.js";

export const AT = "2026-12-17T00:12:00.000Z";

export const FACTS: IssueFacts = {
  issueKey: "AZ-1",
  rule: "python:S1481",
  severity: "MINOR",
  file: "src/library/core.py",
  line: 12,
  message: "Remove the unused local variable.",
  fileHash: sha256("original"),
};

export const JOB_KEY = jobKey(FACTS);

export function openStore(t: TestContext): CrewStore {
  const store = CrewStore.open(join(tempFolder(t, "store"), "crew.sqlite"));
  t.after(() => store.close());
  return store;
}

export function storeWithJob(t: TestContext): CrewStore {
  const store = openStore(t);
  store.transaction(() => store.jobs.insert(JOB_KEY, FACTS, "scout", AT));
  return store;
}
