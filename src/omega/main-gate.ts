import { NoAnswerError } from "../adapters/ask.js";
import type { QualityGate } from "../adapters/types.js";
import type { GateReading, GateVerdict } from "../domain/gate.js";
import { holdMergesText, holdText, MAIN_RED_FIX, MAIN_UNREAD_FIX, turnHoldMergesOn, turnOwnHoldOff } from "../process/hold-merges.js";
import type { Mask } from "../runlog/mask.js";
import { waitForGate, type GateAnswer } from "./read-gate.js";
import { beginServiceOutage, outageOf } from "./service-outage.js";
import { timeOf, type CrewServices } from "./services.js";

/** What the run log says when main's merge commit had no analysis before the gate deadline. */
export const NO_MAIN_ANALYSIS = "no analysis in time";

const firstLine = (text: string): string => text.split("\n", 1)[0] ?? "";

const errorText = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

export interface MainAfterMerge {
  readonly verdict: GateVerdict;
  /** True when the gate was not OK, so merges are held from now on. */
  readonly held: boolean;
}

/**
 * The words for main's gate after a merge. "Went red" only for a complete reading whose status is ERROR; a gate that
 * could not be read says so, with the reason.
 */
export function mainGateWords(prNumber: number, unread: boolean, status: string, reason: string): string {
  if (unread) return `main's gate could not be read after pull request ${prNumber} (${reason})`;
  return status === "ERROR" ? `main's gate went red after pull request ${prNumber}` : `main's gate is ${status} after pull request ${prNumber}`;
}

/**
 * After a merge, main's head is the merge commit. Its analysis is waited for within the gate deadline. A gate that
 * is not OK, no analysis in time, or no answer at all turns `state/HOLD_MERGES` on, and one critical line names the
 * merge, the failing conditions and the prepared fix. A merged job is never parked by this check. A hold because the
 * gate could not be read is saved as the crew's own, so it can be lifted once the gate reads OK; a red one never is.
 * No answer at all from SonarQube starts an outage of it.
 */
export async function checkMainAfterMerge(
  services: CrewServices,
  { jobKey, prNumber, mergedSha }: { readonly jobKey: string; readonly prNumber: number; readonly mergedSha: string | undefined },
): Promise<MainAfterMerge> {
  const { journal, folders, mask } = services;
  let answer: GateAnswer = { verdict: "unavailable", reading: undefined };
  let problems: readonly string[] = mergedSha === undefined ? ["GitHub gave no merge commit"] : [];
  if (mergedSha !== undefined) {
    try {
      answer = await waitForGate(services, { sha: mergedSha });
      problems = answer.reading?.problems ?? [];
    } catch (error) {
      if (!(error instanceof NoAnswerError)) throw error;
      problems = [mask(errorText(error))];
      const service = outageOf(error);
      if (service !== undefined) beginServiceOutage(services, service, error.message, null, error.limited);
    }
  }
  const { verdict, reading } = answer;
  const status = verdict === "unavailable" ? NO_MAIN_ANALYSIS : (reading?.status ?? NO_MAIN_ANALYSIS);
  journal.write({
    jobId: jobKey,
    agent: "supervisor",
    event: "gate.main",
    result: verdict,
    data: {
      when: "after_merge",
      pr: prNumber,
      sha: mergedSha ?? null,
      status,
      analysed: reading?.sha ?? null,
      complete: reading?.complete ?? null,
      problems: problems.join("; "),
    },
  });
  if (verdict === "ok") return { verdict, held: false };
  // Only a complete reading of exactly the merge commit that is not OK is red. Anything else could not be read.
  const unread = verdict !== "not_ok";
  const reason = problems[0] ?? NO_MAIN_ANALYSIS;
  const words = mainGateWords(prNumber, unread, status, reason);
  const fix = unread ? MAIN_UNREAD_FIX : MAIN_RED_FIX;
  const text = holdText(`${words}, merged as ${mergedSha ?? "an unknown commit"}; ${fix}`);
  const turnedOn = services.store.transaction(() => {
    const written = turnHoldMergesOn(folders.state, text);
    if (written) services.store.mergeHolds.add({ runId: services.runId, kind: unread ? "unread" : "red", text, pr: prNumber, at: timeOf(services) });
    return written;
  });
  journal.write({
    jobId: jobKey,
    agent: "supervisor",
    event: "merges.held_by_crew",
    result: `${words}, so merges are held`,
    critical: true,
    data: {
      when: "after_merge",
      pr: prNumber,
      sha: mergedSha ?? null,
      status,
      reading: unread ? "unread" : "red",
      reason: unread ? reason : null,
      problems: problems.join("; "),
      turned_on: turnedOn,
      note: fix,
    },
  });
  return { verdict, held: true };
}

/**
 * After an outage ends: when the newest hold the crew wrote was only because main's gate could not be read, and the file
 * still holds exactly the crew's text, main's newest gate is read again. A complete OK reading for main's current head
 * lifts the hold, with one `merges.released_by_crew` line that names the reading. A red hold, the start-of-night hold and
 * a file a person wrote or changed are never lifted. Any error leaves the hold as it is.
 */
export async function releaseUnreadHold(services: CrewServices): Promise<boolean> {
  const { store, folders, journal, adapters } = services;
  const hold = store.mergeHolds.latest();
  if (hold === undefined || hold.kind !== "unread" || hold.releasedAt !== null) return false;
  if (holdMergesText(folders.state) !== hold.text) return false;
  let reading: GateReading | undefined;
  let head: string;
  try {
    reading = await adapters.gate.mainGate();
    head = await adapters.codeHost.mainHead();
  } catch {
    return false;
  }
  if (reading === undefined || !reading.complete || reading.status !== "OK" || reading.sha !== head) return false;
  const words = `OK at ${reading.sha}, complete, for main's current head`;
  const released = store.transaction(() => {
    if (!turnOwnHoldOff(folders.state, hold.text)) return false;
    store.mergeHolds.release(hold.id, timeOf(services));
    journal.save({
      agent: "supervisor",
      event: "merges.released_by_crew",
      result: `main's gate was read again: ${words}; the crew lifted the hold it set when the gate could not be read after pull request ${hold.pr ?? ""}`,
      data: { sha: reading.sha, status: reading.status, complete: true, pr: hold.pr, held_at: hold.at },
    });
    return true;
  });
  if (released) journal.publish();
  return released;
}

/** Main's gate as read once at the start of a night, or why it could not be read. */
export type MainGateAtStart = { readonly reading: GateReading } | { readonly notRead: string };

/** One try, before the night opens. Any error is a reading that was not made, never a stop. */
export async function readMainGateAtStart(gate: QualityGate, mask: Mask): Promise<MainGateAtStart> {
  try {
    const reading = await gate.mainGate();
    return reading === undefined ? { notRead: "main has no analysis" } : { reading };
  } catch (error) {
    return { notRead: mask(errorText(error)) };
  }
}

/** A complete reading of main's newest analysis whose gate is not OK holds the night's merges. */
export const mainIsRed = (atStart: MainGateAtStart | undefined): boolean =>
  atStart !== undefined && "reading" in atStart && atStart.reading.complete && atStart.reading.status !== "OK";
