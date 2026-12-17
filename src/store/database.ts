import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, SCHEMA, SCHEMA_VERSION } from "./schema.js";

export type Database = DatabaseSync;

export class SchemaVersionError extends Error {
  override readonly name = "SchemaVersionError";
}

export class DatabaseDamagedError extends Error {
  override readonly name = "DatabaseDamagedError";
}

export function inTransaction<T>(db: Database, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function storedVersion(db: Database): number | undefined {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (table === undefined) return undefined;
  const row = db.prepare("SELECT value FROM meta WHERE name = 'schema_version'").get();
  return Number(row?.["value"]);
}

function migrateFrom(db: Database, version: number): void {
  for (let next = version + 1; next <= SCHEMA_VERSION; next += 1) {
    const migration = MIGRATIONS[next];
    if (migration === undefined) throw new SchemaVersionError(`There is no migration to schema version ${next}.`);
    db.exec(migration);
  }
  db.prepare("UPDATE meta SET value = ? WHERE name = 'schema_version'").run(String(SCHEMA_VERSION));
}

function prepareSchema(db: Database): void {
  const version = storedVersion(db);
  if (version === undefined) {
    inTransaction(db, () => {
      db.exec(SCHEMA);
      db.prepare("INSERT INTO meta (name, value) VALUES ('schema_version', '1')").run();
      migrateFrom(db, 1);
    });
  } else if (version > SCHEMA_VERSION) {
    throw new SchemaVersionError(
      `The state database has schema version ${version}, and this version of Night Crew knows up to ${SCHEMA_VERSION}. Update Night Crew before starting it.`,
    );
  } else if (version >= 1 && Number.isInteger(version) && version < SCHEMA_VERSION) {
    inTransaction(db, () => migrateFrom(db, version));
  } else if (version !== SCHEMA_VERSION) {
    throw new SchemaVersionError(`The state database has the unknown schema version ${version}.`);
  }
}

function assertIntact(db: Database): void {
  const row = db.prepare("PRAGMA integrity_check").get();
  if (row?.["integrity_check"] !== "ok") throw new DatabaseDamagedError("The state database failed its integrity check.");
}

export function openDatabase(file: string): Database {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    assertIntact(db);
    prepareSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
