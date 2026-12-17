import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function realOrNearest(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(realOrNearest(parent), relative(parent, path));
  }
}

export function isInsideRoot(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Resolves `path` under `root` and refuses a result outside it, including one reached through a link. */
export function safePath(root: string, ...path: string[]): string {
  const base = resolve(root);
  const target = resolve(base, ...path);
  if (!isInsideRoot(base, target) || !isInsideRoot(realOrNearest(base), realOrNearest(target))) {
    throw new Error(`Path is outside its allowed folder: ${path.join(sep)}`);
  }
  return target;
}
