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

export const branchName = (key: string): string => `night-crew/${key}`;

export const pullRequestTitle = (rule: string, key: string): string => `fix(sonar): resolve ${rule} [${key}]`;
