import { existsSync, readFileSync, rmSync } from "node:fs";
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

/** The one line of the switch file as written, the way the crew writes a reason. Undefined when the file is absent. */
export function holdMergesText(stateFolder: string): string | undefined {
  try {
    return readFileSync(holdMergesFile(stateFolder), "utf8").trim();
  } catch {
    return undefined;
  }
}

/** The text the crew writes for a reason, to compare with the file later. */
export const holdText = (reason: string): string => reason.replace(/\s+/gu, " ").trim();

/**
 * Deletes the switch only while it still holds exactly the text the crew wrote. Returns whether it was deleted. A file a
 * person wrote or changed is never touched.
 */
export function turnOwnHoldOff(stateFolder: string, ownText: string): boolean {
  if (holdMergesText(stateFolder) !== ownText) return false;
  rmSync(holdMergesFile(stateFolder), { force: true });
  return true;
}

/** The prepared fix when the crew held merges because main's gate could not be read. */
export const MAIN_UNREAD_FIX =
  "the crew reads main's gate again after an outage and lifts its own hold when the gate is OK; otherwise look at main's analysis, then delete state/HOLD_MERGES";

/** The switch in the words every message and the decision card use. */
export const mergeSwitchWords = (on: boolean): string => (on ? "merges held" : "merges allowed");

export const HOLD_MERGES_NOTE = "merges are switched off for this night (state/HOLD_MERGES)";

/** The prepared fix when the crew turned merges off because main's gate is red. */
export const MAIN_RED_FIX = "look at the failing conditions on main, fix them by pull request, then delete state/HOLD_MERGES";
