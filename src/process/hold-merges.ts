import { existsSync } from "node:fs";
import { safePath } from "../util/safe-path.js";

/** The file that holds every merge of the night while it exists. Fixes, checks, reviews and pull requests go on. */
export const holdMergesFile = (stateFolder: string): string => safePath(stateFolder, "HOLD_MERGES");

/** Read again at every call, so the owner can turn it on or off during a night, as with `state/STOP`. */
export const holdMergesIsOn = (stateFolder: string): boolean => existsSync(holdMergesFile(stateFolder));

/** The switch in the words every message and the decision card use. */
export const mergeSwitchWords = (on: boolean): string => (on ? "merges held" : "merges allowed");

export const HOLD_MERGES_NOTE = "merges are switched off for this night (state/HOLD_MERGES)";
