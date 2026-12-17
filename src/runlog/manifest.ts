import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../util/atomic-file.js";
import { sha256 } from "../util/hash.js";
import { safePath } from "../util/safe-path.js";
import { listLogFiles } from "./log-files.js";

export type Manifest = Readonly<Record<string, string>>;

export const MANIFEST_FILE = "manifest.json";

export const fileHash = (root: string, file: string): string => sha256(readFileSync(safePath(root, file)));

export function readManifest(root: string): Manifest {
  const file = safePath(root, MANIFEST_FILE);
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as Manifest;
}

/** Adds every hour file that is closed, which is each one except the newest. */
export function recordClosedFiles(root: string, newest: string): void {
  const manifest = readManifest(root);
  const missing = listLogFiles(root).filter((file) => file !== newest && manifest[file] === undefined);
  if (missing.length === 0) return;
  const added = Object.fromEntries(missing.map((file) => [file, fileHash(root, file)]));
  writeFileAtomic(safePath(root, MANIFEST_FILE), `${JSON.stringify({ ...manifest, ...added }, null, 2)}\n`);
}
