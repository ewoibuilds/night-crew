import { existsSync } from "node:fs";
import { writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";

/** The file that holds every merge of the night while it exists. Fixes, checks, reviews and pull requests go on. */
export const holdMergesFile = (stateFolder: string): string => safePath(stateFolder, "HOLD_MERGES");

/** Read again at every call, so the owner can turn it on or off during a night, as with `state/STOP`. */
export const holdMergesIsOn = (stateFolder: string): boolean => existsSync(holdMergesFile(stateFolder));

/**
 * The crew turns the switch on itself, with the reason as the file's one line. It lasts across restarts until the owner
 * deletes the file. Returns false when the file was already there; it is then left as it is.
 */
export function turnHoldMergesOn(stateFolder: string, reason: string): boolean {
  if (holdMergesIsOn(stateFolder)) return false;
  writeFileAtomic(holdMergesFile(stateFolder), `${reason.replace(/\s+/gu, " ")}\n`);
  return true;
}

/** The switch in the words every message and the decision card use. */
export const mergeSwitchWords = (on: boolean): string => (on ? "merges held" : "merges allowed");

export const HOLD_MERGES_NOTE = "merges are switched off for this night (state/HOLD_MERGES)";

/** The prepared fix when the crew turned merges off because main's gate is red. */
export const MAIN_RED_FIX = "look at the failing conditions on main, fix them by pull request, then delete state/HOLD_MERGES";
