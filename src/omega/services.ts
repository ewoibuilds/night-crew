import type { CrewAdapters } from "../adapters/types.js";
import { ask, type Question } from "../adapters/ask.js";
import type { AutonomyTable } from "../config/autonomy.js";
import type { CrewLimits } from "../config/limits.js";
import type { ProcessLayer } from "../process/stop-processes.js";
import type { StopControl } from "../process/stop-control.js";
import type { Journal } from "../runlog/journal.js";
import type { Mask } from "../runlog/mask.js";
import type { CrewStore } from "../store/store.js";
import type { CrewMailbox } from "./mailbox.js";

export interface CrewFolders {
  readonly state: string;
  readonly runs: string;
  readonly worktrees: string;
}

/** The tests pause or kill the crew at these points. Production passes a hook that does nothing. */
export interface CrewHooks {
  reached(point: string): Promise<void>;
}

export const NO_HOOKS: CrewHooks = { reached: async () => undefined };

export interface CrewServices {
  readonly runId: string;
  readonly startId: number;
  readonly folders: CrewFolders;
  readonly store: CrewStore;
  readonly journal: Journal;
  readonly mailbox: CrewMailbox;
  readonly adapters: CrewAdapters;
  readonly limits: CrewLimits;
  readonly mask: Mask;
  readonly stop: StopControl;
  readonly processes: ProcessLayer;
  readonly hooks: CrewHooks;
  /** A dry run does every step up to the first push, then stops the crew there. Nothing reaches the fork. */
  readonly dryRun: boolean;
  /** The autonomy table of this start. Production always passes `AUTONOMY`. */
  readonly autonomy: AutonomyTable;
  /** The SonarQube project key from the settings, for the issue link in the decision card. */
  readonly sonarProject?: string;
  /** `owner/name` of the fork from the settings, for links in the Morning Report. */
  readonly githubRepo?: string;
}

export const timeOf = ({ adapters }: Pick<CrewServices, "adapters">): string => adapters.clock.now().toISOString();

/** The messages of the scout and plan of one round. */
export const nightThread = (runId: string, round: number): string => `night:${runId}:round:${round}`;

/** The crew's own waits of one start, so the Sentinel never takes one for a stall. */
export interface CrewWaits {
  /** Waits under way now. */
  active: number;
  /** When the last wait ended, in ms on the crew's clock. */
  endedAtMs: number | undefined;
}

const WAITS = new WeakMap<object, CrewWaits>();

/** The waits of the start that owns this stop control. */
export function crewWaits(stop: object): CrewWaits {
  let waits = WAITS.get(stop);
  if (waits === undefined) {
    waits = { active: 0, endedAtMs: undefined };
    WAITS.set(stop, waits);
  }
  return waits;
}

/**
 * Waits, unless a stop is asked first. Returns false when the wait was cut short. Every wait the crew names in the log
 * (pacing, an idle round, the scout's retry, the model) goes through here, so the Sentinel knows it is one.
 */
export async function pause({ adapters, stop }: Pick<CrewServices, "adapters" | "stop">, ms: number): Promise<boolean> {
  if (stop.drain.aborted) return false;
  const waits = crewWaits(stop);
  waits.active += 1;
  try {
    await adapters.clock.sleep(Math.max(0, ms), stop.drain);
  } catch (error) {
    if (!stop.drain.aborted) throw error;
  } finally {
    waits.active -= 1;
    waits.endedAtMs = adapters.clock.now().getTime();
  }
  return !stop.drain.aborted;
}

export function askAdapter<T>({ adapters, limits, stop }: CrewServices, question: Question<T>): Promise<T> {
  return ask(question, {
    clock: adapters.clock,
    tries: limits.adapterTries,
    pauseMs: limits.adapterPauseMs,
    signal: stop.cancel,
  });
}
