import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inTransaction, type Database } from "../store/database.js";
import { isSameProcess } from "./find-processes.js";
import type { HostProcess } from "./identity.js";
import type { ProcTable } from "./proc-table.js";

export interface LockOwner extends HostProcess {
  readonly acquiredAt: string;
}

export class LockHeldError extends Error {
  override readonly name = "LockHeldError";

  constructor(readonly owner: LockOwner) {
    super(`Night Crew is already running as process ${owner.pid} since ${owner.acquiredAt}.`);
  }
}

const TABLE = `
CREATE TABLE IF NOT EXISTS owner (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  pid INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL
) STRICT`;

function readOwner(db: Database): LockOwner | undefined {
  const row = db.prepare("SELECT * FROM owner WHERE slot = 1").get();
  if (row === undefined) return undefined;
  return {
    pid: Number(row["pid"]),
    startTime: String(row["start_time"]),
    bootId: String(row["boot_id"]),
    acquiredAt: String(row["acquired_at"]),
  };
}

export function ownerIsAlive(owner: LockOwner, bootId: string, table: ProcTable): boolean {
  return owner.bootId === bootId && isSameProcess(table, owner);
}

/** Reads the lock without taking it. */
export function readLock(file: string): LockOwner | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return readOwner(db);
  } finally {
    db.close();
  }
}

/** Checking the old owner and replacing it is one SQLite transaction, so two starters cannot both win. */
export class InstanceLock {
  private constructor(
    private readonly db: Database,
    private readonly self: HostProcess,
    /** A dead process that still held the lock: the last run did not end by itself. */
    readonly takenFrom: LockOwner | undefined,
  ) {}

  static acquire(file: string, self: HostProcess, table: ProcTable, at: string): InstanceLock {
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA synchronous = FULL");
      const previous = inTransaction(db, () => {
        db.exec(TABLE);
        const owner = readOwner(db);
        if (owner !== undefined && ownerIsAlive(owner, self.bootId, table)) throw new LockHeldError(owner);
        db.prepare("INSERT OR REPLACE INTO owner (slot, pid, start_time, boot_id, acquired_at) VALUES (1, ?, ?, ?, ?)").run(
          self.pid,
          self.startTime,
          self.bootId,
          at,
        );
        return owner;
      });
      return new InstanceLock(db, self, previous);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  release(): void {
    this.db.prepare("DELETE FROM owner WHERE pid = ? AND start_time = ?").run(this.self.pid, this.self.startTime);
    this.db.close();
  }
}
