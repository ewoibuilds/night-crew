import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { InstanceLock, LockHeldError, readLock } from "../../src/process/lock.js";
import type { HostProcess } from "../../src/process/identity.js";
import { FakeProcesses, type FakeProcess } from "../support/fake-processes.js";
import { tempFolder } from "../support/files.js";
import { AT } from "../support/store.js";

const FIRST: HostProcess = { pid: 10, startTime: "100", bootId: "boot-1" };
const SECOND: HostProcess = { pid: 20, startTime: "200", bootId: "boot-1" };

const lockFile = (t: TestContext): string => join(tempFolder(t, "lock"), "state", "lock.sqlite");

const acquire = (file: string, self: HostProcess, ...running: FakeProcess[]): InstanceLock =>
  InstanceLock.acquire(file, self, new FakeProcesses(running).table, AT);

/** Takes the lock, lets it go again and returns the dead owner it was taken from. */
function takenFrom(file: string, self: HostProcess, ...running: FakeProcess[]): HostProcess | undefined {
  const lock = acquire(file, self, ...running);
  lock.release();
  return lock.takenFrom;
}

test("a second supervisor is refused while the first is running", (t) => {
  const file = lockFile(t);
  const first = acquire(file, FIRST);
  assert.equal(first.takenFrom, undefined);
  assert.throws(() => acquire(file, SECOND, FIRST), LockHeldError);
  assert.equal(readLock(file)?.pid, FIRST.pid);
  first.release();
  assert.equal(readLock(file), undefined);
  assert.equal(takenFrom(file, SECOND, FIRST), undefined);
});

test("the lock of a dead process is taken over, and the old owner is named", (t) => {
  const file = lockFile(t);
  acquire(file, FIRST);
  assert.equal(takenFrom(file, SECOND)?.pid, FIRST.pid);
});

test("a reused pid with another start time does not hold the lock", (t) => {
  const file = lockFile(t);
  acquire(file, FIRST);
  assert.equal(takenFrom(file, SECOND, { pid: FIRST.pid, startTime: "999" })?.pid, FIRST.pid);
});

test("a lock from before a reboot does not count", (t) => {
  const file = lockFile(t);
  acquire(file, FIRST);
  assert.equal(takenFrom(file, { ...SECOND, bootId: "boot-2" }, FIRST)?.bootId, "boot-1");
});
