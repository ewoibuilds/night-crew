import { NoAnswerError } from "../adapters/ask.js";
import type { QualityGate } from "../adapters/types.js";
import type { GateReading, GateVerdict } from "../domain/gate.js";
import { MAIN_RED_FIX, turnHoldMergesOn } from "../process/hold-merges.js";
import type { Mask } from "../runlog/mask.js";
import { waitForGate, type GateAnswer } from "./read-gate.js";
import type { CrewServices } from "./services.js";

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
 * After a merge, main's head is the merge commit. Its analysis is waited for within the gate deadline. A gate that
 * is not OK, no analysis in time, or no answer at all turns `state/HOLD_MERGES` on, and one critical line names the
 * merge, the failing conditions and the prepared fix. A merged job is never parked by this check.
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
  const merge = `pull request ${prNumber} merged as ${mergedSha ?? "an unknown commit"}`;
  const turnedOn = turnHoldMergesOn(folders.state, `main's gate is ${status} after ${merge}; ${MAIN_RED_FIX}`);
  journal.write({
    jobId: jobKey,
    agent: "supervisor",
    event: "merges.held_by_crew",
    result: `main's gate is ${status} after ${merge}, so merges are held`,
    critical: true,
    data: { when: "after_merge", pr: prNumber, sha: mergedSha ?? null, status, problems: problems.join("; "), turned_on: turnedOn, note: MAIN_RED_FIX },
  });
  return { verdict, held: true };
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
