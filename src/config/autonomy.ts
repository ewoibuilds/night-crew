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

/**
 * The oldest Python the fork supports. It follows `requires-python` in the fork's `pyproject.toml`. The crew reads no
 * file for it: change it here, by pull request, when the fork changes.
 */
export const TARGET_MIN_PYTHON = "3.10";

/** Rules whose usual fix needs syntax from Python 3.10, such as `X | Y` in `isinstance`. */
export const RULES_NEEDING_PYTHON_310: readonly string[] = ["python:S6546"];

/** Above this many changed lines, as the guards count them, a library diff is held for a person at the merge decision. */
export const LIBRARY_AUTOMERGE_MAX_LINES = 30;

/** One row of the rule table. A row only makes a job's mode stricter than the table's mode for its kind. */
export interface RulePolicy {
  readonly rule: string;
  /** Only this file, when set: a path inside the repository. */
  readonly file?: string;
  /** Only this kind of change, when set. */
  readonly kind?: ChangeKind;
  readonly mode: AutonomyMode;
  /** The crew's words for the plan note and the hold note. */
  readonly why: string;
}

/** True when the version `a` (such as "3.8") is older than `b`. */
export function pythonIsOlder(a: string, b: string): boolean {
  const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
  return aMajor < bMajor || (aMajor === bMajor && aMinor < bMinor);
}

/** The rule table for a target that supports Python `targetMinPython` and later. */
export function rulePolicy(targetMinPython: string): readonly RulePolicy[] {
  const needs310: RulePolicy[] = pythonIsOlder(targetMinPython, "3.10")
    ? RULES_NEEDING_PYTHON_310.map((rule) => ({
        rule,
        mode: "skip",
        why: `its fix needs Python 3.10 syntax, and the target declares Python ${targetMinPython}`,
      }))
    : [];
  return [
    ...needs310,
    { rule: "python:S1192", file: "arrow/locales.py", mode: "skip", why: "sharing one string across unrelated languages is not a real fix" },
    { rule: "python:S3776", kind: "library", mode: "pr-only", why: "a cognitive complexity change in the library needs a person's review" },
    { rule: "python:S1135", mode: "pr-only", why: "a TODO note names work a person must decide on" },
    { rule: "python:S1134", mode: "pr-only", why: "a FIXME note names work a person must decide on" },
    { rule: "python:S5843", kind: "library", mode: "pr-only", why: "a complex regular expression change in the library needs a person's review" },
    { rule: "python:S125", kind: "library", mode: "pr-only", why: "removing commented-out code in the library may remove documentation" },
  ];
}

/** The rule table the Planner reads. A denied path still wins over every row. */
export const RULE_POLICY: readonly RulePolicy[] = rulePolicy(TARGET_MIN_PYTHON);

const STRICTNESS: Readonly<Record<AutonomyMode, number>> = { automerge: 0, "pr-only": 1, skip: 2 };

export const stricterMode = (a: AutonomyMode, b: AutonomyMode): AutonomyMode => (STRICTNESS[b] > STRICTNESS[a] ? b : a);

interface JobPath {
  readonly rule: string;
  readonly file: string;
}

/** The row of the rule table that makes this job's mode stricter than its kind's, if there is one. */
export function ruleRowOf(job: JobPath, table: AutonomyTable, rules: readonly RulePolicy[] = RULE_POLICY): RulePolicy | undefined {
  const kind = kindOf(job.file);
  return rules.find(
    (row) =>
      row.rule === job.rule &&
      (row.file === undefined || row.file === job.file) &&
      (row.kind === undefined || row.kind === kind) &&
      STRICTNESS[row.mode] > STRICTNESS[table[kind]],
  );
}

/** The kind and mode the Planner gives a job: the table's mode for its kind, made stricter by the rule table. */
export function plannedAutonomy(
  job: JobPath,
  table: AutonomyTable,
  rules: readonly RulePolicy[] = RULE_POLICY,
): { readonly kind: ChangeKind; readonly mode: AutonomyMode; readonly row: RulePolicy | undefined } {
  const kind = kindOf(job.file);
  const row = ruleRowOf(job, table, rules);
  return { kind, mode: row === undefined ? table[kind] : stricterMode(table[kind], row.mode), row };
}

interface SavedAutonomy extends JobPath {
  readonly changeKind: ChangeKind | null;
  readonly autonomyMode: AutonomyMode | null;
  readonly diffLines: number | null;
}

const overLibraryLimit = ({ kind, mode }: { readonly kind: ChangeKind; readonly mode: AutonomyMode }, diffLines: number | null): boolean =>
  kind === "library" && mode === "automerge" && diffLines !== null && diffLines > LIBRARY_AUTOMERGE_MAX_LINES;

/** The saved kind, and the stricter of the saved mode and the mode the Planner would give the job now. */
function savedAutonomy(job: SavedAutonomy, table: AutonomyTable): { readonly kind: ChangeKind; readonly mode: AutonomyMode; readonly planned: ReturnType<typeof plannedAutonomy> } {
  const planned = plannedAutonomy(job, table);
  const mode = job.autonomyMode === null ? planned.mode : stricterMode(job.autonomyMode, planned.mode);
  return { kind: job.changeKind ?? planned.kind, mode, planned };
}

/**
 * The kind and mode of a job: the stricter of the mode the Planner saved and the mode it would give the job now, so a
 * table changed later never loosens a planned job, and a saved mode stricter than the table stays. A library diff over
 * `LIBRARY_AUTOMERGE_MAX_LINES` changed lines is `pr-only` whatever was saved.
 */
export function autonomyOfJob(job: SavedAutonomy, table: AutonomyTable): { readonly kind: ChangeKind; readonly mode: AutonomyMode } {
  const { kind, mode } = savedAutonomy(job, table);
  const saved = { kind, mode };
  return overLibraryLimit(saved, job.diffLines) ? { ...saved, mode: "pr-only" } : saved;
}

/** The crew's words for why a job is not `automerge`: the diff size, a rule row, or else its kind. */
export function autonomyReason(job: SavedAutonomy, table: AutonomyTable): string {
  const { planned, ...saved } = savedAutonomy(job, table);
  if (overLibraryLimit(saved, job.diffLines)) {
    return `a library diff of ${job.diffLines ?? 0} changed lines is pr-only (the limit for a merge is ${LIBRARY_AUTOMERGE_MAX_LINES})`;
  }
  const words = saved.mode === "pr-only" ? "pr-only" : "skipped by policy";
  if (planned.row !== undefined && planned.row.mode === saved.mode) return `${job.rule} is ${words}: ${planned.row.why}`;
  return `${saved.kind} changes are ${words}`;
}

export const isChangeKind = (value: unknown): value is ChangeKind => (CHANGE_KINDS as readonly unknown[]).includes(value);

export const isAutonomyMode = (value: unknown): value is AutonomyMode => (AUTONOMY_MODES as readonly unknown[]).includes(value);
