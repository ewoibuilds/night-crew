import type { Journal } from "../runlog/journal.js";
import { safePath } from "../util/safe-path.js";
import { holdMergesIsOn } from "./hold-merges.js";
import { killSwitchIsOn } from "./kill-switch.js";

export const SWITCHES_READ = "switches.read";

/** Why the switches were written: a new night, a start after a stop, or a read that found a change. */
export type SwitchesWhen = "night_start" | "restart" | "changed";

interface Seen {
  readonly stop: boolean;
  readonly hold: boolean;
}

/** The last state written for each journal, so a read that changes nothing writes nothing. */
const SEEN = new WeakMap<object, Seen>();

/**
 * Logging only: writes the state of `state/STOP` and `state/HOLD_MERGES` as one `switches.read` line, so the night page
 * can show them from the log. At a start it always writes; on a later read only when a file came or went since the last
 * line. No switch is read for a decision here.
 */
export function noteSwitches(journal: Pick<Journal, "write"> | undefined, stateFolder: string, when: SwitchesWhen): void {
  if (journal === undefined) return;
  const now: Seen = { stop: killSwitchIsOn(safePath(stateFolder, "STOP")), hold: holdMergesIsOn(stateFolder) };
  const before = SEEN.get(journal);
  SEEN.set(journal, now);
  // A read before any start line (a step run on its own) has nothing to compare with.
  if (when === "changed" && (before === undefined || (before.stop === now.stop && before.hold === now.hold))) return;
  journal.write({
    agent: "supervisor",
    event: SWITCHES_READ,
    result: `STOP ${now.stop ? "present" : "absent"}, HOLD_MERGES ${now.hold ? "present" : "absent"}`,
    data: { when, stop_present: now.stop, hold_present: now.hold },
  });
}
