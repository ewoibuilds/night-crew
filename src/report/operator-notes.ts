import { existsSync, readFileSync } from "node:fs";
import type { LogLine } from "../runlog/chain.js";
import { safePath } from "../util/safe-path.js";

/** A note a person writes after a night, in the folder of the night's report: `runs/<date>/operator-notes.md`. */
export const OPERATOR_NOTES_FILE = "operator-notes.md";
export const NOTES_HEADING = "Notes from the team";
export const MAX_NOTE_CHARS = 600;
/** Said when a note exists but nothing in it passed the filter, such as a note that held only a link. */
export const EMPTY_NOTE = "The team left a note, but none of its text passed the filter.";

/** Links of any kind, taken out whole before the characters are filtered. */
const LINK = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s)]*|\b(?:mailto|javascript|data|vbscript|file):\S*/giu;
/** Letters, digits, spaces and basic punctuation stay; everything else goes. */
const NOT_ALLOWED = /[^\p{L}\p{N} .,;:!?'"()-]/gu;

/**
 * A note is outside text: links are removed, then everything but letters, digits and basic punctuation, all on one line,
 * at most MAX_NOTE_CHARS characters. Nothing left in it can shape the report or link anywhere.
 */
export function filterOperatorNote(text: string): string {
  const kept = text
    .replace(LINK, " ")
    .replace(/\s+/gu, " ")
    .replace(NOT_ALLOWED, "")
    .replace(/\(\s*\)/gu, "")
    .replace(/ {2,}/gu, " ")
    .trim();
  return [...kept].slice(0, MAX_NOTE_CHARS).join("").trim();
}

/** The note's file below the runs folder: beside the run's report, in the UTC date folder of its first line. */
export function operatorNotesFile(events: readonly LogLine[]): string {
  const date = (events[0]?.time ?? new Date().toISOString()).slice(0, 10);
  return `${date}/${OPERATOR_NOTES_FILE}`;
}

/** The filtered note of a run, `EMPTY_NOTE` when nothing in it passed, or undefined when there is no note. */
export function readOperatorNote(runsFolder: string, events: readonly LogLine[]): string | undefined {
  const file = safePath(runsFolder, operatorNotesFile(events));
  if (!existsSync(file)) return undefined;
  const text = filterOperatorNote(readFileSync(file, "utf8"));
  return text === "" ? EMPTY_NOTE : text;
}

/** `{ operatorNote }` for report options when the run has a note, else nothing. */
export const operatorNoteOption = (runsFolder: string, events: readonly LogLine[]): { operatorNote?: string } => {
  const note = readOperatorNote(runsFolder, events);
  return note === undefined ? {} : { operatorNote: note };
};
