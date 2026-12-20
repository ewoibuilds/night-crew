import { AUTONOMY, CHANGE_KINDS, plannedAutonomy, RULE_POLICY, type AutonomyMode, type ChangeKind, type RulePolicy } from "../config/autonomy.js";
import { SWITCHES_READ } from "../process/switches.js";
import type { LogLine } from "../runlog/chain.js";
import { NOT_RECORDED } from "./night-story.js";
import { ruleWords } from "./rule-words.js";

/** The exact commands a person runs, from the crew's folder. The page shows them as text and never runs one. */
export const SWITCH_COMMANDS = {
  stopCrew: "touch state/STOP",
  clearStop: "rm state/STOP",
  startCrew: "systemctl --user start night-crew.service",
  holdMerges: "touch state/HOLD_MERGES",
  allowMerges: "rm state/HOLD_MERGES",
  readSchedule: "systemctl --user is-enabled night-crew.timer",
  scheduleOn: "systemctl --user enable --now night-crew.timer",
  scheduleOff: "systemctl --user disable --now night-crew.timer",
  rules: "change src/config/autonomy.ts by pull request",
} as const;

export interface SwitchState {
  /** On means running or merges allowed; undefined when the log does not say. */
  readonly on: boolean | undefined;
  readonly word: string;
  readonly why: string;
  readonly command: string;
}

export interface RuleMode {
  readonly rule: string;
  readonly words: string;
  /** Where the mode applies, in fixed words. */
  readonly scope: string;
  readonly mode: AutonomyMode;
  /** The night's suggestion for the rule, if any; never applied. */
  readonly suggestion?: string;
}

export interface Switches {
  readonly crew: SwitchState;
  readonly merges: SwitchState;
  readonly schedule: { readonly why: string; readonly commands: readonly string[] };
  /** The table's mode for each kind of change. */
  readonly kinds: readonly { readonly kind: ChangeKind; readonly mode: AutonomyMode }[];
  readonly rules: readonly RuleMode[];
}

const REASON = /^[a-z_]{1,30}$/u;

function crewSwitch(stopPresent: boolean | undefined, stop: LogLine | undefined): SwitchState {
  if (stopPresent === true) {
    return { on: false, word: "STOP file present", why: "state/STOP is there: a start stops at once until it is deleted", command: SWITCH_COMMANDS.clearStop };
  }
  if (stop !== undefined) {
    const reason = REASON.test(stop.result) ? stop.result.replaceAll("_", " ") : NOT_RECORDED;
    return { on: false, word: "stopped", why: `stop reason: ${reason}`, command: SWITCH_COMMANDS.startCrew };
  }
  return { on: true, word: "running", why: "the log has no stop line yet", command: SWITCH_COMMANDS.stopCrew };
}

function mergeSwitch(hold: boolean | undefined, byCrew: "red" | "unread" | undefined): SwitchState {
  if (hold === undefined) return { on: undefined, word: NOT_RECORDED, why: "the log holds no read of state/HOLD_MERGES", command: SWITCH_COMMANDS.holdMerges };
  if (!hold) return { on: true, word: "merges on", why: "state/HOLD_MERGES is absent", command: SWITCH_COMMANDS.holdMerges };
  const why =
    byCrew === "unread"
      ? "turned off by the crew because main's SonarQube gate could not be read (state/HOLD_MERGES)"
      : byCrew === "red"
        ? "turned off by the crew after main's SonarQube gate read red (state/HOLD_MERGES)"
        : "state/HOLD_MERGES was set by a person";
  return { on: false, word: "merges off", why, command: SWITCH_COMMANDS.allowMerges };
}

const scopeOf = ({ file, kind }: RulePolicy): string => (file !== undefined ? `in ${file}` : kind !== undefined ? `${kind} changes` : "every file");

/** Each rule worked that night, by mode over its files, then the table's own rows for rules not seen. */
function ruleModes(ruleFiles: ReadonlyMap<string, ReadonlySet<string>>, suggestions: ReadonlyMap<string, string>): RuleMode[] {
  const rows: RuleMode[] = [];
  const withSuggestion = (row: Omit<RuleMode, "suggestion">): RuleMode => {
    const suggestion = suggestions.get(row.rule);
    return suggestion === undefined ? row : { ...row, suggestion };
  };
  for (const [rule, files] of ruleFiles) {
    const byMode = new Map<AutonomyMode, number>();
    for (const file of files) {
      const { mode } = plannedAutonomy({ rule, file }, AUTONOMY);
      byMode.set(mode, (byMode.get(mode) ?? 0) + 1);
    }
    for (const [mode, count] of byMode) {
      const scope = byMode.size === 1 ? `${files.size} ${files.size === 1 ? "file" : "files"} tonight` : `${count} of its ${files.size} files tonight`;
      rows.push(withSuggestion({ rule, words: ruleWords(rule), scope, mode }));
    }
  }
  for (const row of RULE_POLICY.filter(({ rule }) => !ruleFiles.has(rule))) {
    rows.push(withSuggestion({ rule: row.rule, words: ruleWords(row.rule), scope: scopeOf(row), mode: row.mode }));
  }
  return rows;
}

/**
 * The switches as the log last read them: STOP and HOLD_MERGES from the newest `switches.read` line (or the start line
 * for the merge switch in older logs), the rule modes from the rule table. The schedule is read on the host only.
 */
export function switchFacts(
  events: readonly LogLine[],
  stop: LogLine | undefined,
  ruleFiles: ReadonlyMap<string, ReadonlySet<string>>,
  suggestions: ReadonlyMap<string, string>,
): Switches {
  const read = events.findLast(({ event }) => event === SWITCHES_READ);
  const start = events.findLast(({ event }) => event === "crew.start");
  const flag = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
  const stopPresent = flag(read?.data?.["stop_present"]);
  const hold = flag(read?.data?.["hold_present"]) ?? flag(start?.data?.["hold_merges"]);
  const crewLine = events.findLast(({ event, data }) => event === "merges.held_by_crew" || (event === "gate.main" && data?.["held_by_crew"] === true));
  const byCrew = crewLine === undefined ? undefined : crewLine.data?.["reading"] === "unread" ? "unread" : "red";
  return {
    crew: crewSwitch(stopPresent, stop),
    merges: mergeSwitch(hold, byCrew),
    schedule: {
      why: "on or off is read on the host, not in the log, so this page does not say",
      commands: [SWITCH_COMMANDS.readSchedule, SWITCH_COMMANDS.scheduleOn, SWITCH_COMMANDS.scheduleOff],
    },
    kinds: CHANGE_KINDS.map((kind) => ({ kind, mode: AUTONOMY[kind] })),
    rules: ruleModes(ruleFiles, suggestions),
  };
}

export const NO_SWITCHES: Switches = switchFacts([], undefined, new Map(), new Map());
