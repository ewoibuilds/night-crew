import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { CrewAdapters, FoundIssue } from "../../src/adapters/types.js";
import { DEFAULT_LIMITS, type CrewLimits } from "../../src/config/limits.js";
import { runCrew, stateFiles, type CrewOptions } from "../../src/crew.js";
import type { StopReason } from "../../src/domain/stop-reasons.js";
import type { CrewFolders } from "../../src/omega/services.js";
import type { LogLine } from "../../src/runlog/chain.js";
import { readEvents } from "../../src/runlog/log-files.js";
import { CrewStore } from "../../src/store/store.js";
import { fakeAdapters } from "../fakes/adapters.js";
import { FakeWorld, GOOD, type Script } from "../fakes/world.js";
import { tempFolder } from "./files.js";

export const FAST_LIMITS: CrewLimits = {
  ...DEFAULT_LIMITS,
  // The skip clock passes these in moments: a night of two hours, with half an hour between empty rounds.
  nightWindowMs: 2 * 60 * 60_000,
  idleRescanMs: 30 * 60_000,
  gateTimeoutMs: 60,
  gatePollMs: 10,
  adapterPauseMs: 1,
  heartbeatMs: 500,
  sentinelMs: 100,
  killSwitchPollMs: 20,
  stop: { termGraceMs: 1_000, killGraceMs: 2_000, pollMs: 20 },
};

export const issue = (number: number, severity = "MINOR"): FoundIssue => ({
  issueKey: `AZ-${number}`,
  rule: "python:S1481",
  severity,
  file: `library/module_${number}.py`,
  line: 1,
  message: "Remove the unused local variable.",
});

export type IssueScript = Partial<Script> & { readonly file?: string };

export const foldersOf = (root: string): CrewFolders => ({
  state: join(root, "state"),
  runs: join(root, "runs"),
  worktrees: join(root, "worktrees"),
});

export const worldFolder = (root: string): string => join(root, "world");

export interface JobEnd {
  readonly issue: string;
  readonly state: string;
  readonly park: string | null;
  readonly attempts: number;
}

/** One crew with its fakes in a folder of its own. `run` starts it in this process. */
export class TestNight {
  readonly folders: CrewFolders;
  readonly world: FakeWorld;
  adapters: CrewAdapters;

  constructor(readonly root: string) {
    this.folders = foldersOf(root);
    this.world = new FakeWorld(worldFolder(root));
    this.adapters = fakeAdapters(this.world);
  }

  /** A night with one issue per entry. An entry with a `file` puts its issue in that file, so issues can share one. */
  static with(t: TestContext, scripts: Readonly<Record<number, IssueScript>>): TestNight {
    const night = new TestNight(tempFolder(t, "night"));
    night.world.create(
      Object.entries(scripts).map(([number, { file, ...script }]) => {
        const found = issue(Number(number));
        return { issue: file === undefined ? found : { ...found, file }, script: { ...GOOD, ...script } };
      }),
    );
    return night;
  }

  run(options: Partial<CrewOptions> = {}): Promise<StopReason> {
    return runCrew({ folders: this.folders, adapters: this.adapters, secrets: [], limits: FAST_LIMITS, preflight: () => [], ...options });
  }

  withStore<T>(read: (store: CrewStore) => T): T {
    const store = CrewStore.open(stateFiles(this.folders.state).database);
    try {
      return read(store);
    } finally {
      store.close();
    }
  }

  jobs(): JobEnd[] {
    return this.withStore((store) =>
      store.jobs
        .all()
        .map(({ key, issueKey, state, parkReason }) => ({
          issue: issueKey,
          state,
          park: parkReason,
          attempts: store.attempts.ofJob(key).length,
        }))
        .sort((a, b) => a.issue.localeCompare(b.issue, "en")),
    );
  }

  report(): string {
    const [first] = this.events();
    return readFileSync(join(this.folders.runs, first?.time.slice(0, 10) ?? "", `morning-report-${first?.run_id ?? ""}.md`), "utf8");
  }

  events(name?: string): LogLine[] {
    return readEvents(this.folders.runs).filter((line) => name === undefined || line.event === name);
  }
}
