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

const writeManifest = (root: string, manifest: Manifest): void =>
  writeFileAtomic(safePath(root, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

/**
 * Pins every hour file that has no entry yet, except `open`, the file still being written. A file is unpinned before it
 * is written again, so an entry always holds the file as it was when it was pinned.
 */
export function recordFiles(root: string, open?: string): void {
  const manifest = readManifest(root);
  const missing = listLogFiles(root).filter((file) => file !== open && manifest[file] === undefined);
  if (missing.length === 0) return;
  const added = Object.fromEntries(missing.map((file) => [file, fileHash(root, file)]));
  writeManifest(root, { ...manifest, ...added });
}

/** Removes the entry of a pinned file that is about to be written again. */
export function unpin(root: string, file: string): void {
  const manifest = readManifest(root);
  if (manifest[file] === undefined) return;
  writeManifest(root, Object.fromEntries(Object.entries(manifest).filter(([name]) => name !== file)));
}
