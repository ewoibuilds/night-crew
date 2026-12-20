import { autonomyOfJob } from "../config/autonomy.js";
import { handoffReason } from "../domain/agent-handoffs.js";
import { isCriticalPark, isTerminal, type JobState, type ParkReason } from "../domain/states.js";
import { parked, type StepResult } from "../domain/step-result.js";
import { JOB_STEPS, STATE_AFTER, stepNumber, type CrewRole, type JobStep } from "../domain/steps.js";
import { UnknownTransitionError } from "../domain/transitions.js";
import type { Job } from "../store/jobs.js";
import { sumOf, type TokenSpend } from "../store/tokens.js";
import { limitText, MAX_EVIDENCE_BYTES, MAX_FINDING_BYTES } from "../util/limit-text.js";
import { saveHandoff } from "./agent-handoff.js";
import { beginOutage } from "./model-outage.js";
import { timeOf, type CrewServices } from "./services.js";

export interface StepCheckpoint {
  readonly step: JobStep;
  readonly nextStep: JobStep | undefined;
  readonly workflowHash: string;
  readonly body: string;
}

export interface JobUpdate {
  /** The job as this worker last saw it. Its generation fences off a worker that lost the job. */
  readonly job: Job;
  readonly actor: CrewRole;
  readonly result: StepResult;
  readonly to?: JobState;
  readonly checkpoint?: StepCheckpoint;
}

function targetState({ result, to, checkpoint }: JobUpdate): JobState | undefined {
  if (to !== undefined) return to;
  if (result.result === "parked") return "PARKED";
  if (result.result === "superseded") return "SUPERSEDED";
  if (result.result === "held") return "HELD_FOR_PERSON";
  if (result.result === "returned") return "PLANNED";
  return result.result === "passed" && checkpoint !== undefined ? STATE_AFTER[checkpoint.step] : undefined;
}

function stateLabel(services: CrewServices, job: Job): string {
  if (job.state === "PARKED") return `PARKED(${job.parkReason ?? ""})`;
  if (job.state === "HELD_FOR_PERSON") return `HELD_FOR_PERSON(${job.heldBy ?? ""})`;
  if (job.state === "CANDIDATE") return `CANDIDATE(${job.candidateSha?.slice(0, 12) ?? ""})`;
  if (job.state !== "FIXING" || job.attemptId === null) return job.state;
  return `FIXING(${services.store.attempts.get(job.attemptId)?.number ?? 0})`;
}

/** Saves each model run of the step in the current round, and returns what the step's log line says about them. */
function saveSpend(services: CrewServices, job: Job, spend: readonly TokenSpend[], at: string): Record<string, string | number> {
  const { store, runId } = services;
  const round = store.rounds.latest(runId)?.number ?? 0;
  for (const item of spend) store.tokens.add({ runId, round, jobKey: job.key }, item, at);
  const { tokens, runs, runsWithoutTokens, usdMicros, runsWithoutUsd } = sumOf(spend);
  const [first] = spend;
  const attempt = first === undefined ? undefined : store.attempts.get(first.attemptId)?.number;
  const where = { file: job.file, rule: job.rule, ...(attempt === undefined ? {} : { attempt }) };
  return { tokens, runs, runs_without_tokens: runsWithoutTokens, usd_micros: usdMicros, runs_without_usd: runsWithoutUsd, ...where };
}

function saveInTransaction(services: CrewServices, update: JobUpdate, to: JobState | undefined): Job {
  const { store, journal, mask } = services;
  const { job, actor, result, checkpoint } = update;
  const at = timeOf(services);
  const details = {
    ...result.details,
    ...(result.park === undefined ? {} : { parkReason: result.park }),
    ...(result.heldBy === undefined ? {} : { heldBy: result.heldBy }),
  };
  const note = mask(result.note);
  const saved = store.jobs.apply({
    jobKey: job.key,
    generation: job.generation,
    ...(to === undefined ? {} : { to }),
    actor,
    reason: note,
    at,
    details,
  });
  if (result.attempt !== undefined) {
    const { id, status, detail } = result.attempt;
    store.attempts.setStatus(id, status, mask(detail));
  }
  const findingsOf = result.attempt?.id ?? result.findingsAttemptId;
  if (findingsOf !== undefined) {
    for (const { source, text } of result.findings ?? []) {
      store.findings.add(findingsOf, { source, text: limitText(mask(text), MAX_FINDING_BYTES) });
    }
  }
  if (result.diff !== undefined) store.attempts.keepDiff(result.diff.attemptId, limitText(mask(result.diff.patch), MAX_EVIDENCE_BYTES));
  if (result.hold !== undefined) store.holds.add(services.runId, { ...result.hold, at, note: mask(result.hold.note) });
  if (result.outage !== undefined) beginOutage(services, at, { ...result.outage, job });
  const spent = result.spend === undefined ? {} : saveSpend(services, job, result.spend, at);
  if (checkpoint !== undefined) {
    journal.save({
      jobId: job.key,
      agent: actor,
      event: "step.done",
      result: `${checkpoint.step}: ${result.result}`,
      data: { ...result.data, ...spent, step: checkpoint.step, number: stepNumber(checkpoint.step), of: JOB_STEPS.length, note },
    });
    store.runs.countCheckpoint(services.startId);
  }
  if (to !== undefined) {
    journal.save({
      jobId: job.key,
      agent: actor,
      event: "job.state",
      result: stateLabel(services, saved),
      ...(isCriticalState(saved) ? { critical: true } : {}),
      data: {
        state: to,
        from: job.state,
        note,
        file: job.file,
        rule: job.rule,
        issue: job.issueKey,
        severity: job.severity,
        pr: saved.prNumber,
        park: saved.parkReason,
        held: saved.heldBy,
        kind: saved.changeKind,
        // The mode in force: the saved one, or pr-only for a library diff over the limit.
        mode: saved.autonomyMode === null ? null : autonomyOfJob(saved, services.autonomy).mode,
      },
    });
  }
  // A job back in PLANNED starts its next run from the lease, with no checkpoint and no open message.
  if (isTerminal(saved.state) || saved.state === "PLANNED") {
    store.checkpoints.clear(job.key);
    store.deliveries.finish(job.key, at);
  } else if (checkpoint?.nextStep !== undefined) {
    const { step, nextStep, workflowHash, body } = checkpoint;
    store.checkpoints.save({ jobKey: job.key, step, nextStep, workflowHash, body });
    store.deliveries.finish(job.key, at);
    const attemptNumber = saved.attemptId === null ? undefined : store.attempts.get(saved.attemptId)?.number;
    const reason = handoffReason(step, result.result, attemptNumber);
    store.deliveries.ensure(job.key, nextStep, actor, at, (delivery) =>
      saveHandoff(journal, delivery, reason, { key: job.key, attemptId: saved.attemptId }),
    );
  }
  return saved;
}

function isCriticalState(job: Job): boolean {
  return job.state === "QUARANTINED" || (job.state === "PARKED" && job.parkReason !== null && isCriticalPark(job.parkReason));
}

export function parkJob(services: CrewServices, job: Job, reason: ParkReason, note: string): Promise<Job> {
  return saveUpdate(services, { job, actor: "supervisor", result: parked(reason, note) });
}

/** Saves the job, its checkpoint, findings, messages and log events together, and then publishes the events. */
export async function saveUpdate(services: CrewServices, update: JobUpdate): Promise<Job> {
  const { store, journal, hooks } = services;
  const to = targetState(update);
  let saved: Job;
  try {
    saved = store.transaction(() => saveInTransaction(services, update, to));
  } catch (error) {
    if (error instanceof UnknownTransitionError) {
      journal.write({ jobId: error.jobKey, agent: update.actor, event: "job.state", result: "UNKNOWN", critical: true, data: { note: error.message } });
    }
    throw error;
  }
  journal.publish();
  if (to !== undefined) await hooks.reached(`state:${to}`);
  if (update.checkpoint !== undefined) await hooks.reached(`step:${update.checkpoint.step}`);
  return saved;
}
