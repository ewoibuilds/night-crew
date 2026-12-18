import { existsSync, renameSync } from "node:fs";
import {
  FileAgentMailboxStore,
  type AgentMailboxDelivery,
  type AgentMailboxSnapshot,
} from "@future-agi/omega-core";
import type { CrewRole } from "../domain/steps.js";
import type { Delivery, DeliveryStore } from "../store/deliveries.js";
import type { Clock } from "../util/clock.js";
import { sha256 } from "../util/hash.js";
import { withMailboxLockRetry } from "./mailbox-lock.js";

const WORKERS: readonly CrewRole[] = ["scout", "planner", "fixer", "verifier", "breaker", "reviewer"];
const CLOSED = new Set(["acknowledged", "blocked", "failed", "cancelled"]);

const endpoint = (role: string) => ({ kind: "agent", id: role }) as const;

export const mailboxSession = (thread: string): string => `ncs-${sha256(thread).slice(0, 32)}`;

/**
 * Hands work from role to role through Omega's agent mailbox. SQLite holds the messages first and stays
 * the source of truth, because the mailbox file is not synced to disk.
 */
export class CrewMailbox {
  readonly omega: FileAgentMailboxStore;
  /** When the lease this start took on each delivery runs out, in crew clock milliseconds. */
  private readonly leases = new Map<string, number>();

  constructor(
    private readonly file: string,
    private readonly deliveries: DeliveryStore,
    private readonly clock: Pick<Clock, "now">,
    private readonly onWait: (waitedMs: number) => void = () => undefined,
  ) {
    this.omega = new FileAgentMailboxStore(file);
  }

  locked<T>(operation: () => Promise<T>): Promise<T> {
    return withMailboxLockRetry(operation, this.onWait);
  }

  /** Safe to repeat: the same message is recognised and not added twice. */
  async send(delivery: Delivery): Promise<void> {
    const sessionId = mailboxSession(delivery.thread);
    await this.locked(() =>
      this.omega.saveSession({
        id: sessionId,
        objective: `Night Crew ${delivery.thread}`,
        createdAt: this.deliveries.startedAt(delivery.thread) ?? delivery.createdAt,
        participants: [
          { endpoint: endpoint("supervisor"), role: "main" },
          ...WORKERS.map((role) => ({ endpoint: endpoint(role), role: "worker" }) as const),
        ],
      }),
    );
    await this.locked(() =>
      this.omega.appendDelivery({
        id: delivery.id,
        sessionId,
        sequence: delivery.sequence,
        createdAt: delivery.createdAt,
        threadId: delivery.thread,
        message: {
          id: `msg-${delivery.id}`,
          from: endpoint(delivery.sender),
          to: endpoint(delivery.receiver),
          intent: "handoff",
          content: { thread: delivery.thread, step: delivery.step },
          timestamp: delivery.createdAt,
        },
      }),
    );
  }

  /**
   * Takes the lease for one step. Work never starts without it. A step tried again while the lease this start took
   * still runs keeps that lease. Once it has run out, Omega gives a fresh one.
   */
  async claim(delivery: Delivery, leaseMs: number): Promise<void> {
    const held = this.leases.get(delivery.id);
    if (held !== undefined && this.clock.now().getTime() < held) return;
    const sessionId = mailboxSession(delivery.thread);
    for (;;) {
      const now = this.clock.now();
      const claimed = await this.locked(() =>
        this.omega.claimNextDelivery({ sessionId, toId: delivery.receiver }, endpoint(delivery.receiver), {
          leaseMs,
          now: now.toISOString(),
        }),
      );
      if (claimed === undefined) throw new Error(`The ${delivery.receiver} could not claim its ${delivery.step} message.`);
      const origin = await this.originOf(claimed);
      if (origin === delivery.id) {
        this.leases.set(delivery.id, now.getTime() + leaseMs);
        return;
      }
      await this.close(claimed, "left over from a finished step");
    }
  }

  /** Acknowledges every message whose step is committed, including copies that recovery delivered again. */
  async acknowledgeDone(): Promise<number> {
    const done = this.deliveries.toAcknowledge();
    for (const delivery of done) {
      for (const copy of await this.copiesOf(delivery)) await this.close(copy, `${delivery.step} is committed`);
      this.deliveries.acknowledged(delivery.id, this.clock.now().toISOString());
    }
    return done.length;
  }

  snapshot(thread: string): Promise<AgentMailboxSnapshot> {
    return this.locked(() => this.omega.snapshot(mailboxSession(thread)));
  }

  /** Returns where a damaged file was put, or undefined when the file can be read. */
  async setAsideIfDamaged(): Promise<string | undefined> {
    if (!existsSync(this.file)) return undefined;
    try {
      await this.locked(() => this.omega.listSessions());
      return undefined;
    } catch {
      const evidence = `${this.file}.damaged-${this.clock.now().getTime()}`;
      renameSync(this.file, evidence);
      return evidence;
    }
  }

  private async originOf(delivery: AgentMailboxDelivery): Promise<string> {
    let { id, parentDeliveryId } = delivery;
    while (parentDeliveryId !== undefined) {
      id = parentDeliveryId;
      parentDeliveryId = (await this.locked(() => this.omega.getDelivery(id)))?.parentDeliveryId;
    }
    return id;
  }

  private async copiesOf(delivery: Delivery): Promise<AgentMailboxDelivery[]> {
    const all = await this.locked(() =>
      this.omega.listDeliveries({ sessionId: mailboxSession(delivery.thread), includeExpired: true }),
    );
    const copies: AgentMailboxDelivery[] = [];
    for (const item of all) {
      if (!CLOSED.has(item.status) && (await this.originOf(item)) === delivery.id) copies.push(item);
    }
    return copies;
  }

  private async close(delivery: AgentMailboxDelivery, summary: string): Promise<void> {
    const by = delivery.claimedBy ?? delivery.message.to;
    const at = this.clock.now().toISOString();
    await this.locked(() => this.omega.acknowledgeDelivery(delivery.id, { status: "handled", by, at, summary }));
  }
}
