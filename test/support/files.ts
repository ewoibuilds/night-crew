import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function tempFolder(t: TestContext, name: string): string {
  const folder = mkdtempSync(join(tmpdir(), `night-crew-${name}-`));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export function appendLine(file: string, line: string): void {
  appendFileSync(file, `${line}\n`);
}

export function readLines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
}
