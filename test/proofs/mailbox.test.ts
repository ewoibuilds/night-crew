import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { FileAgentMailboxStore } from "@future-agi/omega-core";
import { disableTelemetry } from "../../src/config/telemetry.js";
import { withMailboxLockRetry } from "../../src/omega/mailbox-lock.js";
import { killHard, startChild } from "../support/child.js";
import { tempFolder } from "../support/files.js";
import { waitUntil } from "../support/wait.js";
import { openSession, send, SESSION_ID } from "./mailbox-writer.js";

const WRITER = new URL("./mailbox-writer.js", import.meta.url);
const MAX_KILLS = 20;

before(() => disableTelemetry());

test("the mailbox opens again after a kill during a write", async (t) => {
  const file = join(tempFolder(t, "mailbox"), "mailboxes.json");
  const lock = `${file}.lock`;
  await openSession(new FileAgentMailboxStore(file));

  let killedInsideWrite = false;
  for (let kill = 0; kill < MAX_KILLS && !killedInsideWrite; kill += 1) {
    const child = startChild(t, WRITER, [file]);
    await waitUntil("the writer holds the lock", () => existsSync(lock));
    await killHard(child);
    killedInsideWrite = existsSync(lock);
  }
  assert.ok(killedInsideWrite, "no kill landed while the lock was held");

  const reopened = new FileAgentMailboxStore(file);
  await withMailboxLockRetry(() => send(reopened, "after-the-kill", "still works"));
  const deliveries = await reopened.listDeliveries({ sessionId: SESSION_ID });
  assert.ok(deliveries.some((delivery) => delivery.id === "after-the-kill"));
});

test("a fresh lock whose pid was reused is retried until it succeeds", async (t) => {
  const file = join(tempFolder(t, "reused-pid"), "mailboxes.json");
  const store = new FileAgentMailboxStore(file);
  await openSession(store);
  const lock = `${file}.lock`;
  mkdirSync(lock);
  const owner = { pid: process.ppid, token: "left-behind", createdAt: new Date().toISOString(), storePath: file };
  writeFileSync(join(lock, "owner.json"), JSON.stringify(owner));

  let retries = 0;
  await withMailboxLockRetry(
    () => send(store, "after-the-wait", "still works"),
    () => {
      retries += 1;
    },
  );

  assert.ok(retries >= 1, "Omega's own wait was long enough, so nothing was proved");
  assert.notEqual(await store.getDelivery("after-the-wait"), undefined);
});
