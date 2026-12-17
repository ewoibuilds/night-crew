import type { CrewAdapters } from "../adapters/types.js";
import { ask, type Question } from "../adapters/ask.js";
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
}

export const timeOf = ({ adapters }: Pick<CrewServices, "adapters">): string => adapters.clock.now().toISOString();

export const nightThread = (runId: string): string => `night:${runId}`;

export function askAdapter<T>({ adapters, limits, stop }: CrewServices, question: Question<T>): Promise<T> {
  return ask(question, {
    clock: adapters.clock,
    tries: limits.adapterTries,
    pauseMs: limits.adapterPauseMs,
    signal: stop.cancel,
  });
}
