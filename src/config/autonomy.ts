/**
 * How far the crew may go on its own, by kind of change. The owner changes this table by pull request, never at
 * runtime, so a night always runs with the table it started with.
 *
 * - `automerge`: the crew opens the pull request and merges it when every floor passes.
 * - `pr-only`: the crew opens the pull request with its decision card and stops there. A person decides; the crew never
 *   merges or closes it.
 * - `skip`: the Planner skips the job.
 *
 * A denied path (`isDeniedPath`) is skipped whatever this table says: no mode loosens it.
 */
export const CHANGE_KINDS = ["tests", "docs", "library", "other"] as const;

export type ChangeKind = (typeof CHANGE_KINDS)[number];

export const AUTONOMY_MODES = ["automerge", "pr-only", "skip"] as const;

export type AutonomyMode = (typeof AUTONOMY_MODES)[number];

export type AutonomyTable = Readonly<Record<ChangeKind, AutonomyMode>>;

export const AUTONOMY: AutonomyTable = {
  tests: "automerge",
  docs: "automerge",
  library: "automerge",
  other: "pr-only",
};

/**
 * The kind of a change, from the path of its one file:
 * - `tests`: a `tests/` folder anywhere in the path, or a file named `test_*.py`;
 * - `docs`: a `docs/` folder anywhere in the path, or a `.md` or `.rst` file;
 * - `library`: any other `.py` file;
 * - `other`: everything else.
 */
export function kindOf(file: string): ChangeKind {
  const parts = file.split("/");
  const folders = parts.slice(0, -1);
  const name = parts.at(-1) ?? "";
  if (folders.includes("tests") || /^test_.*\.py$/.test(name)) return "tests";
  if (folders.includes("docs") || /\.(md|rst)$/.test(name)) return "docs";
  if (name.endsWith(".py")) return "library";
  return "other";
}

/** The kind and mode the Planner saved on a job. A job planned before they were saved gets them from its file and the table. */
export function autonomyOfJob(
  job: { readonly file: string; readonly changeKind: ChangeKind | null; readonly autonomyMode: AutonomyMode | null },
  table: AutonomyTable,
): { readonly kind: ChangeKind; readonly mode: AutonomyMode } {
  const kind = job.changeKind ?? kindOf(job.file);
  return { kind, mode: job.autonomyMode ?? table[kind] };
}

export const isChangeKind = (value: unknown): value is ChangeKind => (CHANGE_KINDS as readonly unknown[]).includes(value);

export const isAutonomyMode = (value: unknown): value is AutonomyMode => (AUTONOMY_MODES as readonly unknown[]).includes(value);
