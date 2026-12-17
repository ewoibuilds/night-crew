import type { CrewEvent, Outbox } from "../store/outbox.js";
import type { Clock } from "../util/clock.js";
import type { RunLog } from "./writer.js";

export type EventFacts = Omit<CrewEvent, "time" | "monoMs" | "runId">;

/** Joins the outbox to the log file. Nothing is marked as written before its line is on disk. */
export class Journal {
  constructor(
    private readonly outbox: Outbox,
    private readonly log: RunLog,
    private readonly clock: Pick<Clock, "now" | "monoMs">,
    readonly runId: string,
  ) {}

  /** Call this inside the transaction that makes the change. */
  save(facts: EventFacts): void {
    this.outbox.add(this.stamp(facts));
  }

  /** For events that describe no saved change. */
  write(facts: EventFacts): void {
    this.log.append(this.stamp(facts));
  }

  publish(): void {
    const pending = this.outbox.pending();
    for (const { id, event } of pending) this.log.append(event, id);
    this.markPublished(pending.map(({ id }) => id));
  }

  /** On restart: writes the lines a crash left out, once. Returns how many were missing. */
  catchUp(): number {
    const pending = this.outbox.pending();
    const written = this.log.alreadyWritten(pending);
    const missing = pending.filter(({ id }) => !written.has(id));
    for (const { id, event } of missing) this.log.append(event, id);
    this.markPublished(pending.map(({ id }) => id));
    return missing.length;
  }

  flush(): void {
    this.log.flush();
  }

  private markPublished(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.log.flush();
    for (const id of ids) this.outbox.markWritten(id);
  }

  private stamp(facts: EventFacts): CrewEvent {
    return { time: this.clock.now().toISOString(), monoMs: this.clock.monoMs(), runId: this.runId, ...facts };
  }
}
