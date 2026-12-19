import { existsSync, readFileSync, rmSync } from "node:fs";
import { criticalContent } from "../notify/messages.js";
import { CLAIM_MS, enqueueMessage, newSenderId } from "../notify/notifier.js";
import { SlackWebhook, type SlackSettings } from "../notify/slack.js";
import { CrewStore } from "../store/store.js";
import { runRole } from "../omega/runtime.js";
import { writeMorningReport } from "../report/morning-report.js";
import type { LinkSettings } from "../domain/links.js";
import { readEvents } from "../runlog/log-files.js";
import type { Mask } from "../runlog/mask.js";
import { RunLog } from "../runlog/writer.js";
import { isSameProcess } from "../process/find-processes.js";
import { checkHeartbeat, readBeat, type Beat, type HeartbeatHealth } from "../process/heartbeat.js";
import { readBootId, type HostProcess } from "../process/identity.js";
import { InstanceLock } from "../process/lock.js";
import type { ProcTable } from "../process/proc-table.js";
import { writeFileAtomic } from "../util/atomic-file.js";
import type { Clock } from "../util/clock.js";
import { safePath } from "../util/safe-path.js";

const MISSED_BEATS = 6;
const MINUTE = 60_000;
/** How long the Watchdog gives systemd and the resume to bring the crew back after its one restart. */
export const RESTART_GRACE_MS = 10 * MINUTE;
/** These stops write their own report, so a unit that failed after one of them is not a crew down. */
const CLOSED_BY_CREW = new Set(["crash_loop", "circuit_open", "fatal"]);

/** Runs in a process of its own, so it still works when the crew does not. */
export function watchHeartbeat(file: string, heartbeatMs: number, clock: Pick<Clock, "monoMs">): Promise<HeartbeatHealth> {
  return runRole("watchdog", async () => checkHeartbeat(file, readBootId(), clock.monoMs(), heartbeatMs * MISSED_BEATS));
}

/** `timer` runs every minute while the crew unit runs. `down` runs once when the unit has failed for good. */
export type WatchdogMode = "timer" | "down";

/**
 * One silent spell: the heartbeat stopped at `beatTime` (null when there was none). The Watchdog restarts the crew at
 * most once per spell, and writes the crew-down record at most once per spell.
 */
export interface SilentSpell {
  readonly beatTime: string | null;
  readonly startedAt: string;
  /** The process the Watchdog killed, or null when there was none it could prove to be the crew. */
  readonly killedPid: number | null;
  readonly downAt: string | null;
}

export interface WatchdogFiles {
  readonly heartbeat: string;
  readonly lock: string;
  readonly spell: string;
  readonly runsFolder: string;
  /** The crew's `crew.sqlite`, whose Slack outbox holds the crew-down message. */
  readonly database?: string;
}

/** The Watchdog sends one message, so a short wait. */
export const CREW_DOWN_TIMEOUT_MS = 5_000;

export interface WatchdogOptions {
  readonly files: WatchdogFiles;
  readonly clock: Pick<Clock, "now" | "monoMs">;
  readonly bootId: string;
  readonly table: ProcTable;
  readonly self: HostProcess;
  readonly kill: (pid: number) => void;
  readonly mask: Mask;
  readonly heartbeatMs: number;
  /** Goes to stderr, which systemd keeps in the journal. */
  readonly journal: (line: string) => void;
  /** Without it, or without a critical webhook, crew down is only saved for the next crew start to send. */
  readonly slack?: SlackSettings;
  /** The fork and the SonarQube project, for links in the rewritten Morning Report. */
  readonly links?: LinkSettings;
}

export type WatchdogAction = "none" | "killed" | "waiting" | "crew_down" | "already_down" | "closed_by_crew";

export interface WatchdogOutcome {
  readonly health: HeartbeatHealth;
  readonly action: WatchdogAction;
  readonly exitCode: number;
  readonly lines: readonly string[];
}

function readSpell(file: string): SilentSpell | undefined {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SilentSpell) : undefined;
}

const saveSpell = (file: string, spell: SilentSpell): void => writeFileAtomic(file, `${JSON.stringify(spell)}\n`);

/**
 * Says whether the crew closed the night itself with a stop that writes its own report. The Reporter's own lines after
 * the stop (`report.warning`, `report.voice`) are not the crew's work, so they are passed over.
 */
function closedByCrew(runsFolder: string): string | undefined {
  const last = readEvents(runsFolder).findLast(({ event }) => !event.startsWith("report."));
  return last?.event === "crew.stop" && CLOSED_BY_CREW.has(last.result) ? last.result : undefined;
}

/** Appends `crew.down` to the run log and rewrites the Morning Report, but only while no crew holds the lock. */
function logCrewDown(options: WatchdogOptions, why: string, incident: string): string {
  const { files, clock, table, self, mask } = options;
  const runId = readEvents(files.runsFolder).at(-1)?.run_id;
  if (runId === undefined) return "not written: the run log has no run";
  let lock: InstanceLock;
  try {
    lock = InstanceLock.acquire(files.lock, self, table, clock.now().toISOString());
  } catch (error) {
    return `not written: ${error instanceof Error ? error.message : String(error)}`;
  }
  try {
    const log = new RunLog(files.runsFolder, mask, clock);
    const repaired = log.repair === undefined ? {} : { repaired_file: log.repair.file, bytes_cut: log.repair.bytesCut };
    log.append({
      time: clock.now().toISOString(),
      monoMs: clock.monoMs(),
      runId,
      agent: "watchdog",
      event: "crew.down",
      result: "the crew is down and needs a person",
      critical: true,
      data: { note: why, incident, ...repaired },
    });
    log.close();
    writeMorningReport({ runsFolder: files.runsFolder, runId, mask, ...(options.links === undefined ? {} : { links: options.links }) });
    return `written to the run log of ${runId}, and the Morning Report rewritten`;
  } catch (error) {
    return `not written: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    lock.release();
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Sends one claimed message, and tries once more if that fails. */
async function sendTwice(webhook: SlackWebhook, body: string): Promise<{ ok: boolean; error: string }> {
  let error = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await webhook.send(body);
    if (result.ok) return { ok: true, error: "" };
    error = result.error;
  }
  return { ok: false, error };
}

/**
 * Saves crew down in the crew's Slack outbox, then sends that one message to `critical` itself, because no crew is
 * there to send it. A failed send gives the claim back, so the next crew start sends it once. It never throws.
 */
async function sendCrewDown(options: WatchdogOptions, why: string, spell: SilentSpell): Promise<string> {
  const { files, clock, mask, slack } = options;
  if (files.database === undefined || !existsSync(files.database)) return "Slack: not saved, there is no crew database";
  let store: CrewStore;
  try {
    store = CrewStore.open(files.database);
  } catch (error) {
    return `Slack: not saved: ${errorText(error)}`;
  }
  const abort = new AbortController();
  try {
    const runId = readEvents(files.runsFolder).at(-1)?.run_id ?? "unknown";
    const key = `crew_down:${spell.startedAt}`;
    const at = clock.now();
    const content = criticalContent("Night Crew is down and needs a person.", why, [why]);
    enqueueMessage(store.slack, { kind: "crew_down", key, content }, { runId, mask, at, dedupeMs: Number.POSITIVE_INFINITY });
    const url = slack?.webhooks.critical;
    if (url === undefined || url === "") return "Slack: saved, and no critical webhook is set, so the next crew start sends it";
    const by = newSenderId("watchdog");
    const message = store.slack.claimNext(by, at.toISOString(), CLAIM_MS, key);
    if (message === undefined) return "Slack: already sent, or being sent by another process";
    const webhook = new SlackWebhook("critical", url, {
      mask,
      clock: { now: () => clock.now(), sleep: async () => undefined },
      signal: abort.signal,
      timeoutMs: slack?.timeoutMs ?? CREW_DOWN_TIMEOUT_MS,
      ...(slack?.allowPlainHttp === true ? { allowPlainHttp: true } : {}),
    });
    const sent = await sendTwice(webhook, message.body);
    if (sent.ok) {
      store.slack.markSent(message.id, by, clock.now().toISOString());
      return "Slack: sent to critical";
    }
    store.slack.release(message.id, by);
    return mask(`Slack: not sent (${sent.error}), so the next crew start sends it`);
  } catch (error) {
    return mask(`Slack: not sent: ${errorText(error)}`);
  } finally {
    abort.abort();
    store.close();
  }
}

/** The journal line, the incident file, the Slack message and, when the lock is free, the `crew.down` log line and the report. */
async function writeCrewDown(options: WatchdogOptions, mode: WatchdogMode, why: string, beat: Beat | undefined, spell: SilentSpell): Promise<string[]> {
  const { files, clock, mask } = options;
  const time = clock.now().toISOString();
  const incident = `${time.slice(0, 10)}/incident-${time.slice(11, 19).replaceAll(":", "")}-${process.pid}.json`;
  const log = logCrewDown(options, why, incident);
  const slack = await sendCrewDown(options, why, spell);
  const facts = { time, kind: "crew_down", mode, why, heartbeat: beat ?? null, spell, log, slack };
  writeFileAtomic(safePath(files.runsFolder, incident), `${mask(JSON.stringify(facts, null, 2))}\n`);
  const line = mask(`CRITICAL Night Crew is down: ${why}. Incident: runs/${incident}. Log line: ${log}. ${slack}.`);
  options.journal(line);
  return [line];
}

async function check(options: WatchdogOptions, mode: WatchdogMode): Promise<WatchdogOutcome> {
  const { files, clock, bootId, table, heartbeatMs } = options;
  const health = checkHeartbeat(files.heartbeat, bootId, clock.monoMs(), heartbeatMs * MISSED_BEATS);
  const beat = readBeat(files.heartbeat);
  const beatTime = beat?.time ?? null;
  const now = clock.now();
  const saved = readSpell(files.spell);
  // A beat after the spell began means the crew came back, so any silence now is a new spell.
  const spell = saved?.beatTime === beatTime ? saved : undefined;

  if (mode === "down") {
    const closed = closedByCrew(files.runsFolder);
    if (closed !== undefined) {
      return { health, action: "closed_by_crew", exitCode: 0, lines: [`The crew closed the night itself with ${closed}; its report is written.`] };
    }
    if (spell !== undefined && spell.downAt !== null) {
      return { health, action: "already_down", exitCode: 0, lines: [`The crew-down record of this spell was written at ${spell.downAt}.`] };
    }
    const started = spell ?? { beatTime, startedAt: now.toISOString(), killedPid: null, downAt: null };
    const down = { ...started, downAt: now.toISOString() };
    saveSpell(files.spell, down);
    const lines = await writeCrewDown(options, mode, "the crew unit failed and systemd will not restart it", beat, down);
    return { health, action: "crew_down", exitCode: 0, lines };
  }

  if (health === "alive") {
    rmSync(files.spell, { force: true });
    return { health, action: "none", exitCode: 0, lines: ["Heartbeat: alive"] };
  }
  if (spell === undefined) {
    const proven = beat !== undefined && beat.bootId === bootId && isSameProcess(table, beat);
    if (proven) options.kill(beat.pid);
    saveSpell(files.spell, { beatTime, startedAt: now.toISOString(), killedPid: proven ? beat.pid : null, downAt: null });
    const lines = proven
      ? [`Heartbeat: ${health}. Process ${beat.pid} was killed once, so systemd restarts the crew.`]
      : [`Heartbeat: ${health}. No running crew could be proven to be the one that wrote it, so nothing was killed.`];
    for (const line of lines) options.journal(line);
    return { health, action: proven ? "killed" : "waiting", exitCode: 0, lines };
  }
  if (spell.downAt !== null) return { health, action: "already_down", exitCode: 1, lines: [`Heartbeat: ${health}. The crew has been down since ${spell.downAt}.`] };
  const waited = now.getTime() - Date.parse(spell.startedAt);
  if (waited < RESTART_GRACE_MS) {
    return { health, action: "waiting", exitCode: 0, lines: [`Heartbeat: ${health}. Waiting for the restart since ${spell.startedAt}.`] };
  }
  const down = { ...spell, downAt: now.toISOString() };
  saveSpell(files.spell, down);
  const why = `no heartbeat since ${beatTime ?? "the start"}, and ${Math.round(waited / MINUTE)} min after its one restart it is still ${health}`;
  return { health, action: "crew_down", exitCode: 1, lines: await writeCrewDown(options, mode, why, beat, down) };
}

/** Never does job work. In `down` mode it never kills. */
export function runWatchdog(options: WatchdogOptions, mode: WatchdogMode): Promise<WatchdogOutcome> {
  return runRole("watchdog", () => check(options, mode));
}
