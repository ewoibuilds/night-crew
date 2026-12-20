import { randomBytes } from "node:crypto";
import { CredentialError } from "./adapters/ask.js";
import { limitedText, retryText, type RetryRelay } from "./adapters/http.js";
import type { CrewAdapters } from "./adapters/types.js";
import { report } from "./agents/reporter.js";
import { startSentinel } from "./agents/sentinel.js";
import { DEFAULT_LIMITS, type CrewLimits } from "./config/limits.js";
import type { SlackContent } from "./notify/blocks.js";
import { reportContent } from "./notify/messages.js";
import { Notifier, type NotifierOptions } from "./notify/notifier.js";
import { disableTelemetry } from "./config/telemetry.js";
import { machineProblems } from "./doctor/machine.js";
import { FatalError, STOP_EXIT_CODES, type StopReason } from "./domain/stop-reasons.js";
import { CrewMailbox } from "./omega/mailbox.js";
import { runNight } from "./omega/night-run.js";
import { nightWindowText } from "./omega/night-window.js";
import { nowMs, windowEnd, windowNote } from "./omega/rounds.js";
import { NO_HOOKS, type CrewFolders, type CrewHooks, type CrewServices } from "./omega/services.js";
import { Heartbeat } from "./process/heartbeat.js";
import { ownProcess, type HostProcess } from "./process/identity.js";
import { killSwitchIsOn, watchKillSwitch } from "./process/kill-switch.js";
import { noteSwitches } from "./process/switches.js";
import { handleIncident, installLastResort, type LastResortOptions } from "./process/last-resort.js";
import { InstanceLock, LockHeldError } from "./process/lock.js";
import { linuxProcTable } from "./process/proc-table.js";
import { handleSignals } from "./process/signals.js";
import { StopControl, type StopRequest } from "./process/stop-control.js";
import { linuxProcessLayer, type ProcessLayer } from "./process/stop-processes.js";
import { CONTINUED_RUN, NEW_RUN, reportFacts, writeMorningReport } from "./report/morning-report.js";
import { makeVoiceNote, type VoiceDeps } from "./report/voice.js";
import { dashboardFolderOf, writeCrewDashboard, type CrewTarget } from "./report/crew-dashboard.js";
import { operatorNoteOption } from "./report/operator-notes.js";
import { resumeCrew, type LastStop } from "./resume/resume.js";
import { Journal } from "./runlog/journal.js";
import { readEvents } from "./runlog/log-files.js";
import { AUTONOMY, CHANGE_KINDS, type AutonomyTable } from "./config/autonomy.js";
import { holdMergesIsOn, MAIN_RED_FIX, mergeSwitchWords, turnHoldMergesOn } from "./process/hold-merges.js";
import { mainIsRed, readMainGateAtStart, type MainGateAtStart } from "./omega/main-gate.js";
import { probeModelAtStart, settleModelAtStart } from "./omega/model-outage.js";
import type { ModelProbeAnswer } from "./adapters/types.js";
import { createMask, type Mask } from "./runlog/mask.js";
import { LogDamagedError, RunLog } from "./runlog/writer.js";
import { DatabaseDamagedError, SchemaVersionError } from "./store/database.js";
import { wasCrash, windowEndOf, type ClosedNight, type Start } from "./store/runs.js";
import { CrewStore } from "./store/store.js";
import { safePath } from "./util/safe-path.js";
import { linkSettingsOf, type LinkSettings } from "./domain/links.js";

const CRASH_LOOP = 3;

/** What the crew knows before the preflight runs. */
export interface PreflightStart {
  /** The start probe's answer, or undefined when no probe is set up. */
  readonly modelReachable: boolean | undefined;
  /** A run of the same night is open in the state, so this start continues it. */
  readonly continuedNight: boolean;
}

/** The problems alone, or the problems and the warnings. */
export type PreflightAnswer = readonly string[] | { readonly problems: readonly string[]; readonly warnings: readonly string[] };

export interface CrewOptions {
  readonly folders: CrewFolders;
  readonly adapters: CrewAdapters;
  readonly secrets: readonly string[];
  readonly limits?: CrewLimits;
  readonly hooks?: CrewHooks;
  readonly processes?: ProcessLayer;
  readonly stop?: StopControl;
  /**
   * Each problem it returns names its check. Any problem stops the night before it starts, as `preflight_failed`. A
   * warning is written to the log and the night starts. It learns what the start probe found of the model.
   */
  readonly preflight?: (start: PreflightStart) => PreflightAnswer | Promise<PreflightAnswer>;
  /** Sends critical messages and reports to Slack beside the crew. Without it, nothing is sent. */
  readonly slack?: NotifierOptions["slack"];
  /** Takes the retries of SonarQube's and GitHub's reads; each becomes one `http.retry` line of the run log. */
  readonly httpRetries?: RetryRelay;
  /** Stops the crew at the first push, before anything is sent. Its folders must be its own. */
  readonly dryRun?: boolean;
  /** The instance lock. By default the state folder's; a dry run takes the real crew's, so only one of them runs. */
  readonly lock?: string;
  /** The autonomy table. Only tests pass their own; production always uses `AUTONOMY`. */
  readonly autonomy?: AutonomyTable;
  /** The SonarQube project key, NIGHTCREW_SONAR_PROJECT. The decision card links the issue only when it is given. */
  readonly sonarProject?: string;
  /** NIGHTCREW_GITHUB_REPO, `owner/name` of the fork. The Morning Report links pull requests only when it is given. */
  readonly githubRepo?: string;
  /** How the voice note is made after the report, best effort. Without it, no voice note is made. */
  readonly voice?: VoiceDeps;
  /** Writes the crew dashboard after the log is closed. Only tests pass their own; production uses `writeCrewDashboard`. */
  readonly dashboard?: (target: CrewTarget) => unknown;
}

export const stateFiles = (folder: string) => ({
  database: safePath(folder, "crew.sqlite"),
  lock: safePath(folder, "lock.sqlite"),
  heartbeat: safePath(folder, "heartbeat.json"),
  killSwitch: safePath(folder, "STOP"),
  mailbox: safePath(folder, "mailbox.json"),
});

/** Opened state of one start, kept together so that the stop can close all of it. */
interface OpenedCrew {
  readonly services: CrewServices;
  readonly log: RunLog;
  readonly start: Start;
  readonly last: LastStop | undefined;
  /** The previous start crashed, whether or not this start continues its night. */
  readonly previousCrashed: boolean;
  readonly inCrashLoop: boolean;
  readonly notifier: Notifier | undefined;
  /** The probe of the model before the night opened, or undefined when no probe is set up. */
  readonly modelAtStart: ModelProbeAnswer | undefined;
  /** A run of the same night was open in the state, and this start continues it. */
  readonly continuedNight: boolean;
}

const newRunId = (now: Date): string => `${now.toISOString().slice(0, 19).replaceAll(":", "-")}Z-${randomBytes(3).toString("hex")}`;

function say(text: string): void {
  process.stderr.write(`${text}\n`);
}

function lastStop(store: CrewStore, log: RunLog, runId: string | undefined): LastStop | undefined {
  const [previous] = store.runs.recent(1);
  const line = readEvents(log.root, runId).at(-1);
  if (runId === undefined || previous === undefined || line === undefined) return undefined;
  return { at: line.time, crashed: wasCrash(previous) };
}

/** Why this start did not continue the open night it found. */
function closedNightText({ runId, reason, windowEnd }: ClosedNight): string {
  if (reason === "window_closed") return `night ${runId} was closed late, at the next start: its window ended at ${windowEnd}`;
  return `night ${runId} was closed at the next start: it stopped with ${reason}, which finishes the night`;
}

/** The words of the start line for main's gate as read before the night opened. */
function mainGateFacts(atStart: MainGateAtStart): { readonly gate: string; readonly sha: string | null; readonly problems: string } {
  if ("notRead" in atStart) return { gate: `not read: ${atStart.notRead}`, sha: null, problems: "" };
  const { status, complete, sha, problems } = atStart.reading;
  return { gate: complete ? status : `${status} (not complete)`, sha, problems: problems.join("; ") };
}

function openCrew(
  options: CrewOptions,
  self: HostProcess,
  mask: Mask,
  stop: StopControl,
  { mainAtStart, modelAtStart }: { readonly mainAtStart: MainGateAtStart; readonly modelAtStart: ModelProbeAnswer | undefined },
): OpenedCrew {
  const { folders, adapters, limits = DEFAULT_LIMITS, hooks = NO_HOOKS, processes = linuxProcessLayer() } = options;
  const { clock } = adapters;
  const files = stateFiles(folders.state);
  const store = CrewStore.open(files.database);
  try {
    const log = new RunLog(folders.runs, mask, clock);
    const { continued: unfinished, closed } = store.runs.chooseNight(clock.now(), limits.nightWindowMs);
    const runId = unfinished ?? newRunId(clock.now());
    const journal = new Journal(store.outbox, log, clock, runId);
    // Listens before the catch-up, so a line a crash left out still becomes its message.
    const notifier = options.slack === undefined ? undefined : new Notifier({ store, mask, clock, runId, limits, slack: options.slack, autonomy: options.autonomy ?? AUTONOMY });
    if (notifier !== undefined) journal.observe((line) => notifier.take(line));
    options.httpRetries?.attach(
      (retry) => {
        const { service, method, label, retry: number, of, waitMs, error } = retry;
        journal.write({ agent: "supervisor", event: "http.retry", result: retryText(retry), data: { service, method, path: label, retry: number, of, wait_ms: waitMs, error } });
      },
      (limited) => {
        const { service, method, label, status, waitMs, header } = limited;
        const data = { service, method, path: label, status, wait_s: Math.ceil(waitMs / 1_000), header };
        journal.write({ agent: "supervisor", event: "http.limited", result: limitedText(limited), data });
      },
    );
    const missing = journal.catchUp();
    const last = lastStop(store, log, unfinished);
    const recent = store.runs.recent(CRASH_LOOP);
    const inCrashLoop = recent.length === CRASH_LOOP && recent.every((start) => wasCrash(start) && start.checkpoints === 0);
    const previousCrashed = recent[0] !== undefined && wasCrash(recent[0]);

    const startedNow = clock.now().toISOString();
    const start = store.runs.begin(runId, self.pid, startedNow);
    const { perNight, nightWindowMs, idleRescanMs, value } = limits;
    const startedAt = store.runs.startedAt(runId);
    const windowEnd = new Date(windowEndOf(startedAt, nightWindowMs)).toISOString();
    const night = nightWindowText({ continued: unfinished !== undefined, startedAt, windowEnd, now: startedNow });
    say(night);
    const autonomy = options.autonomy ?? AUTONOMY;
    const main = mainGateFacts(mainAtStart);
    // Main's newest analysis is red: the night starts with merges held, by the same switch the owner uses.
    const heldByCrew = mainIsRed(mainAtStart) && turnHoldMergesOn(folders.state, `main's gate is ${main.gate} at ${main.sha ?? ""} at the night's start; ${MAIN_RED_FIX}`);
    const holdMerges = holdMergesIsOn(folders.state);
    journal.write({
      agent: "supervisor",
      event: "crew.start",
      result: unfinished === undefined ? NEW_RUN : CONTINUED_RUN,
      data: {
        pid: self.pid,
        max_jobs: perNight.jobs,
        max_fixer_runs: perNight.fixerRuns,
        max_pull_requests: perNight.pullRequests,
        max_merges: perNight.merges,
        window_ms: nightWindowMs,
        // The night this start belongs to, in UTC, and the same in words for a person.
        night_started_at: startedAt,
        window_end: windowEnd,
        night,
        idle_rescan_ms: idleRescanMs,
        max_wasted_share: value.maxWastedShare,
        // The switch as read at the start, in the words of the decision card. It is read again at every merge.
        hold_merges: holdMerges,
        merge_switch: mergeSwitchWords(holdMerges),
        main_gate: main.gate,
        main_gate_sha: main.sha,
        held_by_crew: heldByCrew,
        autonomy: CHANGE_KINDS.map((kind) => `${kind} ${autonomy[kind]}`).join(", "),
        // Null when no probe is set up. The probe's detail is the crew's own words.
        model_reachable: modelAtStart?.reachable ?? null,
        model_probe: modelAtStart?.detail ?? "not probed",
        ...(last === undefined ? {} : { stopped_at: last.at, crashed: last.crashed }),
      },
    });
    if (closed !== undefined) {
      const result = closedNightText(closed);
      say(result);
      journal.write({ agent: "supervisor", event: "night.closed", result, data: { run_id: closed.runId, reason: closed.reason, window_end: closed.windowEnd } });
    }
    journal.write({
      agent: "supervisor",
      event: "gate.main",
      result: "notRead" in mainAtStart ? "not_read" : mainIsRed(mainAtStart) ? "not_ok" : mainAtStart.reading.complete ? "ok" : "unavailable",
      data: { when: "night_start", sha: main.sha, status: main.gate, problems: main.problems, held_by_crew: heldByCrew },
    });
    noteSwitches(journal, folders.state, unfinished === undefined ? "night_start" : "restart");
    if (log.repair !== undefined) {
      const { file, bytesCut } = log.repair;
      journal.write({ agent: "supervisor", event: "log.repaired", result: `${bytesCut} bytes of a torn line cut`, data: { file } });
    }
    if (missing > 0) journal.write({ agent: "supervisor", event: "log.caught_up", result: `${missing} lines added` });
    journal.flush();
    const mailbox = new CrewMailbox(files.mailbox, store.deliveries, clock, (waitedMs) =>
      journal.write({ agent: "supervisor", event: "mailbox.locked", result: `waited ${waitedMs} ms` }),
    );
    const dryRun = options.dryRun === true;
    const project = {
      ...(options.sonarProject === undefined ? {} : { sonarProject: options.sonarProject }),
      ...(options.githubRepo === undefined ? {} : { githubRepo: options.githubRepo }),
    };
    const services = { runId, startId: start.id, folders, store, journal, mailbox, adapters, limits, mask, stop, processes, hooks, dryRun, autonomy, ...project };
    return { services, log, start, last, previousCrashed, inCrashLoop, notifier, modelAtStart, continuedNight: unfinished !== undefined };
  } catch (error) {
    store.close();
    throw error;
  }
}

const isProblemList = (answer: PreflightAnswer): answer is readonly string[] => Array.isArray(answer);

async function recordVortex({ adapters, journal }: CrewServices): Promise<void> {
  const { vortexReady } = adapters;
  let result = "off";
  if (vortexReady !== undefined) result = (await vortexReady().catch(() => false)) ? "ready" : "not ready";
  journal.write({ agent: "supervisor", event: "preflight.vortex", result });
}

async function work(opened: OpenedCrew, preflight: NonNullable<CrewOptions["preflight"]>): Promise<StopRequest> {
  const { services, last, previousCrashed, inCrashLoop, modelAtStart, continuedNight } = opened;
  if (inCrashLoop) return { reason: "crash_loop", note: `${CRASH_LOOP} crashes in a row without a new checkpoint` };
  const answer = await preflight({ modelReachable: modelAtStart?.reachable, continuedNight });
  const { problems, warnings } = isProblemList(answer) ? { problems: answer, warnings: [] } : answer;
  // A warning, such as the provider check of a model the start probe found out, starts the night all the same.
  for (const warning of warnings) services.journal.write({ agent: "supervisor", event: "preflight.warning", result: warning });
  if (problems.length > 0) return { reason: "preflight_failed", note: problems.join("; "), problems };
  await recordVortex(services);
  await resumeCrew(services, last, previousCrashed);
  // Before the first scout: a model that cannot be reached starts the night waiting, not spending its first jobs.
  settleModelAtStart(services, modelAtStart);
  await runNight(services);
  if (services.stop.request === undefined) throw new FatalError("The night loop ended without a reason to stop.");
  return services.stop.request;
}

/** Starts everything that runs beside the job loop, and returns a function that ends all of it. */
function startWatches({ services, start, notifier }: OpenedCrew, self: HostProcess): () => void {
  const { stop, limits, folders, adapters, journal, store } = services;
  notifier?.start((facts) => journal.write(facts));
  const files = stateFiles(folders.state);
  const operatorStop = (note: string, graceMs?: number, reason: "operator_stop" | "hangup" = "operator_stop"): void => {
    noteSwitches(journal, folders.state, "changed");
    journal.write({ agent: "supervisor", event: "stop.asked", result: note });
    stop.ask({ reason, note }, graceMs);
  };
  const heartbeat = new Heartbeat(files.heartbeat, self, adapters.clock);
  heartbeat.start(limits.heartbeatMs);
  if (killSwitchIsOn(files.killSwitch)) operatorStop("kill switch");
  // The night loop watches the window on the crew's clock. This timer is the backstop, for a step that runs past it.
  const left = Math.max(0, windowEnd(services) - nowMs(services));
  const window = setTimeout(() => stop.ask({ reason: "window_closed", note: windowNote(services) }), left);
  window.unref();
  const ends = [
    () => heartbeat.stop(),
    () => clearTimeout(window),
    () => stop.dispose(),
    startSentinel(services),
    // A hang-up is a lost terminal, not a person ending the night, so the next start continues it (see `endsNight`).
    handleSignals((signal) => operatorStop(signal, limits.signalGraceMs, signal === "SIGHUP" ? "hangup" : "operator_stop")),
    watchKillSwitch(files.killSwitch, () => operatorStop("kill switch"), limits.killSwitchPollMs),
    installLastResort(lastResortFor(services, () => store.runs.recent(1)[0]?.id === start.id)),
  ];
  return () => {
    for (const end of ends) end();
  };
}

function lastResortFor(services: CrewServices, isCurrent: () => boolean): LastResortOptions {
  const { journal, folders, mask, adapters, runId } = services;
  return {
    runsFolder: folders.runs,
    mask,
    clock: adapters.clock,
    logIncident: (incident, message) => {
      if (isCurrent()) journal.publish();
      const note = message.split("\n", 1)[0] ?? "";
      journal.write({ agent: "supervisor", event: "crew.incident", result: "unexpected error", critical: true, data: { incident, note } });
      journal.flush();
    },
    writeReport: () => {
      writeMorningReport({ runsFolder: folders.runs, runId, mask, links: linkSettingsOf(services) });
    },
  };
}

/** The report's message, built from the log's facts and never from the Markdown file. */
function reportMessage(runsFolder: string, runId: string, reason: StopReason, file: string, links: LinkSettings, voiceNote?: string): SlackContent | undefined {
  try {
    const events = readEvents(runsFolder, runId);
    return reportContent(reportFacts(events, undefined, { links, runId, ...operatorNoteOption(runsFolder, events) }), reason, file, voiceNote);
  } catch {
    return undefined;
  }
}

const CRITICAL_STOPS: ReadonlySet<StopReason> = new Set<StopReason>(["fatal", "crash_loop", "circuit_open", "preflight_failed"]);

/**
 * Rewrites `runs/index.html` in the top runs folder after the log is closed, so it reads this run's whole log and its
 * chain check passes. Best effort and never critical: the log cannot be written any more, so a failure is one masked
 * line on stderr (the service journal), and the old index.html stays, as the write is atomic.
 */
function refreshDashboard(services: CrewServices, write: (target: CrewTarget) => unknown): void {
  const { folders, mask } = services;
  try {
    write({ runsFolder: dashboardFolderOf(folders.runs), mask, links: linkSettingsOf(services) });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    say(`The crew dashboard runs/index.html was not refreshed at the stop: ${mask(why).split("\n", 1)[0] ?? ""}`);
  }
}

async function finish(
  { services, log, start, notifier }: OpenedCrew,
  { reason, note, problems }: StopRequest,
  { voice, dashboard = writeCrewDashboard }: Pick<CrewOptions, "voice" | "dashboard">,
): Promise<void> {
  const { journal, store, folders, mask, runId, adapters } = services;
  // Recorded first, so nothing beside the loop writes after the stop's own lines.
  services.stop.ask({ reason, note });
  notifier?.quiet();
  journal.publish();
  journal.write({
    agent: "supervisor",
    event: "crew.stop",
    result: reason,
    ...(CRITICAL_STOPS.has(reason) ? { critical: true } : {}),
    // One problem a line, for the critical message of a failed start.
    data: { note, exit: STOP_EXIT_CODES[reason], ...(problems === undefined ? {} : { problems: problems.join("\n") }) },
  });
  journal.flush();
  const links = linkSettingsOf(services);
  const warn = (note: string): void => journal.write({ agent: "reporter", event: "report.warning", result: note });
  const reportFile = await report({ runsFolder: folders.runs, runId, mask, links, warn });
  // Best effort and never critical: the briefing is one log line naming its engine or why it was skipped, and the stop
  // goes on. Slack only names its file.
  const spoken =
    voice === undefined
      ? undefined
      : await makeVoiceNote({ runsFolder: folders.runs, runId, mask, links }, voice, (outcome) =>
          journal.write(
            outcome.result === "written"
              ? {
                  agent: "reporter",
                  event: "report.voice",
                  result: "written",
                  data: { file: outcome.wav, engine: outcome.engine, ...(outcome.kokoro === undefined ? {} : { kokoro: outcome.kokoro }) },
                }
              : { agent: "reporter", event: "report.voice", result: "skipped", data: { reason: outcome.reason } },
          ),
        );
  const voiceNote = spoken?.result === "written" ? spoken.wav : undefined;
  if (notifier !== undefined) await notifier.finish(reportMessage(folders.runs, runId, reason, reportFile, links, voiceNote));
  store.runs.end(start, reason, adapters.clock.now().toISOString());
  log.close();
  store.close();
  refreshDashboard(services, dashboard);
}

/**
 * After an operator stop is asked (a signal or the kill switch), the processes the crew started may die of the same
 * signal and fail their step. Such an error belongs to the stop. A `FatalError` is still fatal.
 */
const isPartOfStop = (asked: StopRequest, error: unknown): boolean =>
  (asked.reason === "operator_stop" || asked.reason === "hangup") && !(error instanceof FatalError);

async function runOpened(options: CrewOptions, opened: OpenedCrew, self: HostProcess): Promise<StopReason> {
  const { services } = opened;
  const endWatches = startWatches(opened, self);
  try {
    let request: StopRequest;
    try {
      request = await work(opened, options.preflight ?? (() => machineProblems(options.folders.state)));
    } catch (error) {
      const asked = services.stop.request;
      if (asked !== undefined && (services.stop.cancel.aborted || isPartOfStop(asked, error))) {
        if (!services.stop.cancel.aborted) {
          // A child the same Ctrl+C killed fails its step. That is the stop, not a bug: no incident file is written.
          const note = services.mask((error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "");
          services.journal.write({ agent: "supervisor", event: "stop.error_after_stop", result: "an error after the stop request is part of the stop", data: { note } });
        }
        request = asked;
      } else if (error instanceof CredentialError) {
        // An explained stop, not a bug: the owner has to fix a setting. No incident file is written.
        request = { reason: "fatal", note: error.message };
      } else {
        handleIncident(error, lastResortFor(services, () => true));
        request = { reason: "fatal", note: error instanceof Error ? error.message : String(error) };
      }
    }
    await finish(opened, request, options);
    return request.reason;
  } finally {
    endWatches();
  }
}

/** State that cannot be trusted is never repaired by guessing: the crew says so and stops. */
function refuseToOpen(error: unknown, options: CrewOptions, mask: Mask): StopReason {
  const { folders, adapters } = options;
  if (error instanceof SchemaVersionError) {
    say(error.message);
    return "preflight_failed";
  }
  if (!(error instanceof DatabaseDamagedError) && !(error instanceof LogDamagedError)) throw error;
  handleIncident(error, {
    runsFolder: folders.runs,
    mask,
    clock: adapters.clock,
    logIncident: () => undefined,
    writeReport: () => {
      const runId = readEvents(folders.runs).at(-1)?.run_id;
      if (runId !== undefined) writeMorningReport({ runsFolder: folders.runs, runId, mask, links: linkSettingsOf(options) });
    },
  });
  say(error.message);
  return "fatal";
}

/** Runs one night, or continues the one that was interrupted. Returns why it stopped. */
export async function runCrew(options: CrewOptions): Promise<StopReason> {
  disableTelemetry();
  const { folders, adapters, stop = new StopControl() } = options;
  const mask = createMask(options.secrets);
  const self = ownProcess();
  let lock: InstanceLock;
  try {
    lock = InstanceLock.acquire(options.lock ?? stateFiles(folders.state).lock, self, linuxProcTable, adapters.clock.now().toISOString());
  } catch (error) {
    if (!(error instanceof LockHeldError)) throw error;
    say(error.message);
    return "preflight_failed";
  }
  try {
    const mainAtStart = await readMainGateAtStart(adapters.gate, mask);
    const modelAtStart = await probeModelAtStart(adapters.model, stop.cancel);
    let opened: OpenedCrew;
    try {
      opened = openCrew(options, self, mask, stop, { mainAtStart, modelAtStart });
    } catch (error) {
      return refuseToOpen(error, options, mask);
    }
    return await runOpened(options, opened, self);
  } finally {
    lock.release();
  }
}
