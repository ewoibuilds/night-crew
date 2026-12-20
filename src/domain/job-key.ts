const SHA256 = /^[0-9a-f]{64}$/;

/** Keeps the key usable in a branch name and still one-to-one with its parts. */
function encode(part: string): string {
  if (part === "") throw new Error("A job key part is empty.");
  return part.replace(/[^A-Za-z0-9-]/gu, (character) => `_${(character.codePointAt(0) ?? 0).toString(16)}_`);
}

export interface JobKeyParts {
  readonly issueKey: string;
  readonly rule: string;
  readonly fileHash: string;
}

export function jobKey({ issueKey, rule, fileHash }: JobKeyParts): string {
  if (!SHA256.test(fileHash)) throw new Error("A job key needs the sha256 of the file.");
  return `${encode(issueKey)}.${encode(rule)}.${fileHash}`;
}

/** SonarQube may still list a fixed issue until its next analysis, so a merge this recent still covers its issue. */
export const MERGED_COVER_MS = 24 * 60 * 60_000;

/** The reason a job ends SUPERSEDED when another job's pull request already covers its issue. */
export const COVERED_NOTE = "another pull request already covers this issue";

/**
 * Whether a job's pull request covers its issue, by the crew's own records. `covered`: a pull request is open (PR_OPEN,
 * or held without a recorded number) or merged less than `MERGED_COVER_MS` ago. `ask`: a held job's pull request may
 * have been closed or merged by a person since, which only GitHub can tell. `none`: no pull request covers the issue.
 */
export function coverByState(
  { state, prNumber }: { readonly state: string; readonly prNumber: number | null },
  updatedAt: string | undefined,
  now: Date,
): "covered" | "ask" | "none" {
  if (state === "PR_OPEN") return "covered";
  if (state === "HELD_FOR_PERSON") return prNumber === null ? "covered" : "ask";
  if (state !== "MERGED") return "none";
  const mergedAt = updatedAt === undefined ? Number.NaN : Date.parse(updatedAt);
  return now.getTime() - mergedAt < MERGED_COVER_MS ? "covered" : "none";
}

/** One branch per attempt, so a branch name never takes another commit. The fork's workflow analyses `nightcrew/**`. */
export function branchName(key: string, attemptNumber: number): string {
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1) throw new Error("An attempt number starts at 1.");
  return `nightcrew/${key}/attempt-${attemptNumber}`;
}

/** GitHub and `git log --oneline` show a title of this length whole. */
export const MAX_TITLE_CHARS = 72;

const CUT = ".../";

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** The path whole when it fits, else its last whole parts after `.../`, else the end of its last part. */
function shortPath(file: string, room: number): string {
  if ([...file].length <= room) return file;
  const parts = file.split("/");
  for (let index = 1; index < parts.length; index += 1) {
    const tail = parts.slice(index).join("/");
    if (CUT.length + [...tail].length <= room) return `${CUT}${tail}`;
  }
  const keep = room - CUT.length;
  return keep > 0 ? `${CUT}${[...file].slice(-keep).join("")}` : CUT;
}

/** The pull request title and the subject of the Fixer's commit: what was fixed and where, for a person to read. */
export function pullRequestTitle(rule: string, file: string): string {
  const head = `fix(sonar): ${oneLine(rule)} in `;
  const title = `${head}${shortPath(oneLine(file), MAX_TITLE_CHARS - [...head].length)}`;
  return [...title].slice(0, MAX_TITLE_CHARS).join("");
}

/** The Fixer's commit: the title, then the job key as a plain sentence, so git never reads it as a trailer. */
export const fixCommitMessage = (rule: string, file: string, key: string): string =>
  `${pullRequestTitle(rule, file)}\n\nCrew job key ${key}.`;
