import type { SQLOutputValue } from "node:sqlite";
import { inTransaction, type Database } from "./database.js";

export interface NewSlackMessage {
  readonly runId: string;
  readonly kind: string;
  readonly route: string;
  readonly key: string;
  /** The Block Kit payload, already masked. */
  readonly body: string;
}

export interface SlackMessage extends NewSlackMessage {
  readonly id: number;
  readonly createdAt: string;
  readonly tries: number;
}

const ISO_PAST = "0000-01-01T00:00:00.000Z";

/** A message can be saved from inside a change's transaction, so it joins one that is open. */
const atomically = <T>(db: Database, work: () => T): T => (db.isTransaction ? work() : inTransaction(db, work));

const before = (at: string, ms: number): string => (Number.isFinite(ms) ? new Date(Date.parse(at) - ms).toISOString() : ISO_PAST);

function toMessage(row: Record<string, SQLOutputValue>): SlackMessage {
  return {
    id: Number(row["id"]),
    runId: String(row["run_id"]),
    kind: String(row["kind"]),
    route: String(row["route"]),
    key: String(row["message_key"]),
    body: String(row["body"]),
    createdAt: String(row["created_at"]),
    tries: Number(row["tries"]),
  };
}

/**
 * The Slack outbox. A message is saved first and sent later, by the crew or by the Watchdog. A row is claimed before
 * its send, so two processes never send it at the same time, and a claim that is not finished runs out.
 */
export class SlackMessageStore {
  constructor(private readonly db: Database) {}

  /** Saves a message unless one with the same key, its own or one it covers, was saved within `dedupeMs`. Returns whether it was saved. */
  enqueue(message: NewSlackMessage, at: string, dedupeMs: number): boolean {
    return atomically(this.db, () => {
      if (this.seen(message.key, before(at, dedupeMs))) return false;
      this.insert(message, at);
      return true;
    });
  }

  /**
   * Saves one message for the keys not saved within `dedupeMs`, its own or covered by another message, and records every
   * key it covers, so none of them is sent again. `build` gets those keys in order. Returns them; none means nothing was
   * saved.
   */
  enqueueCovering(keys: readonly string[], at: string, dedupeMs: number, build: (fresh: readonly string[]) => NewSlackMessage): readonly string[] {
    return atomically(this.db, () => {
      const since = before(at, dedupeMs);
      const fresh = [...new Set(keys)].filter((key) => !this.seen(key, since));
      if (fresh.length === 0) return [];
      const id = this.insert(build(fresh), at);
      const cover = this.db.prepare("INSERT OR IGNORE INTO slack_message_keys (message_id, message_key, created_at) VALUES (?, ?, ?)");
      for (const key of fresh) cover.run(id, key, at);
      return fresh;
    });
  }

  /** The keys a message covers, in the order they were saved. */
  keysOf(id: number): string[] {
    return this.db.prepare("SELECT message_key FROM slack_message_keys WHERE message_id = ? ORDER BY rowid").all(id).map((row) => String(row["message_key"]));
  }

  private seen(key: string, since: string): boolean {
    const own = this.db.prepare("SELECT 1 FROM slack_messages WHERE message_key = ? AND created_at >= ? LIMIT 1").get(key, since);
    return own !== undefined || this.db.prepare("SELECT 1 FROM slack_message_keys WHERE message_key = ? AND created_at >= ? LIMIT 1").get(key, since) !== undefined;
  }

  private insert(message: NewSlackMessage, at: string): number {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO slack_messages (run_id, kind, route, message_key, body, created_at, next_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(message.runId, message.kind, message.route, message.key, message.body, at, at);
    return Number(lastInsertRowid);
  }

  /** Claims the oldest due message, critical ones first. A claim older than `claimMs` counts as released. */
  claimNext(by: string, at: string, claimMs: number, key?: string): SlackMessage | undefined {
    return atomically(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT * FROM slack_messages
           WHERE sent_at IS NULL AND next_at <= ? AND (claimed_by IS NULL OR claimed_at < ?) AND (? IS NULL OR message_key = ?)
           ORDER BY route = 'critical' DESC, id LIMIT 1`,
        )
        .get(at, before(at, claimMs), key ?? null, key ?? null);
      if (row === undefined) return undefined;
      this.db.prepare("UPDATE slack_messages SET claimed_at = ?, claimed_by = ? WHERE id = ?").run(at, by, Number(row["id"]));
      this.db.prepare("INSERT INTO slack_tries (at) VALUES (?)").run(at);
      return toMessage(row);
    });
  }

  markSent(id: number, by: string, at: string): void {
    this.db.prepare("UPDATE slack_messages SET sent_at = ?, tries = tries + 1, last_error = NULL WHERE id = ? AND claimed_by = ?").run(at, id, by);
  }

  /** A failed send waits until `nextAt`. The error is masked by the caller. */
  markFailed(id: number, by: string, nextAt: string, error: string): void {
    this.db
      .prepare("UPDATE slack_messages SET claimed_by = NULL, tries = tries + 1, next_at = ?, last_error = ? WHERE id = ? AND claimed_by = ?")
      .run(nextAt, error, id, by);
  }

  /** Gives a claim back without counting a try, for a send that was cut short by the stop. */
  release(id: number, by: string): void {
    this.db.prepare("UPDATE slack_messages SET claimed_by = NULL WHERE id = ? AND claimed_by = ?").run(id, by);
  }

  /** Sends tried since a time, by every process. */
  triesSince(since: string): number {
    this.db.prepare("DELETE FROM slack_tries WHERE at < ?").run(before(since, 60 * 60_000));
    return Number(this.db.prepare("SELECT COUNT(*) AS tries FROM slack_tries WHERE at >= ?").get(since)?.["tries"]);
  }

  /** Messages that are not sent yet. */
  backlog(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS waiting FROM slack_messages WHERE sent_at IS NULL").get()?.["waiting"]);
  }

  /** The earliest time at which a waiting message is due, or undefined when none waits. */
  nextDue(): string | undefined {
    const value = this.db.prepare("SELECT MIN(next_at) AS due FROM slack_messages WHERE sent_at IS NULL").get()?.["due"];
    return typeof value === "string" ? value : undefined;
  }

  all(): (SlackMessage & { readonly sentAt: string | null; readonly lastError: string | null })[] {
    return this.db
      .prepare("SELECT * FROM slack_messages ORDER BY id")
      .all()
      .map((row) => ({
        ...toMessage(row),
        sentAt: typeof row["sent_at"] === "string" ? row["sent_at"] : null,
        lastError: typeof row["last_error"] === "string" ? row["last_error"] : null,
      }));
  }
}
