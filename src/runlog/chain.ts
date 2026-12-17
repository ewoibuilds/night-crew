import type { CrewEvent } from "../store/outbox.js";
import { sha256 } from "../util/hash.js";

export const FIRST_HASH = "0".repeat(64);

export interface LogLine {
  readonly time: string;
  readonly mono_ms: number;
  readonly run_id: string;
  readonly job_id: string | null;
  readonly agent: string;
  readonly event: string;
  readonly result: string;
  readonly critical?: true;
  readonly data?: Readonly<Record<string, string | number | boolean | null>>;
  /** Names the saved change this line describes, so a restart can tell whether it was already written. */
  readonly change_id?: number;
  readonly prev_hash: string;
}

export function toLine(event: CrewEvent, previousHash: string, changeId?: number): string {
  const line: LogLine = {
    time: event.time,
    mono_ms: event.monoMs,
    run_id: event.runId,
    job_id: event.jobId ?? null,
    agent: event.agent,
    event: event.event,
    result: event.result,
    ...(event.critical === true ? { critical: true } : {}),
    ...(event.data === undefined ? {} : { data: event.data }),
    ...(changeId === undefined ? {} : { change_id: changeId }),
    prev_hash: previousHash,
  };
  return JSON.stringify(line);
}

export const hashLine = (line: string): string => sha256(line);

export function parseLine(text: string): LogLine | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const line = value as Partial<LogLine>;
    const complete =
      typeof line.time === "string" &&
      typeof line.run_id === "string" &&
      typeof line.event === "string" &&
      typeof line.prev_hash === "string";
    return complete ? (line as LogLine) : undefined;
  } catch {
    return undefined;
  }
}
