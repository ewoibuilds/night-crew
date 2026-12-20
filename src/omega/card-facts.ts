import { autonomyOfJob } from "../config/autonomy.js";
import { FIXER_MODEL } from "../config/models.js";
import { minimalCard, pullRequestBody, type CardFacts } from "../domain/decision-card.js";
import { holdMergesIsOn } from "../process/hold-merges.js";
import { parseLine, type LogLine } from "../runlog/chain.js";
import { listLogFiles, readCompleteLines } from "../runlog/log-files.js";
import { MAX_ATTEMPTS, type Attempt } from "../store/attempts.js";
import type { JobRun } from "./job-run.js";

type Data = NonNullable<LogLine["data"]>;

/**
 * The step lines of one attempt, from every hour file of every start, oldest first. A crew killed between `verify` and
 * `open_pr` wrote them in an earlier file. A file that cannot be read is passed over.
 */
export function attemptSteps(root: string, jobKey: string, attemptId: string): Map<string, Data> {
  const found = new Map<string, Data>();
  for (const file of listLogFiles(root)) {
    let lines: string[];
    try {
      lines = readCompleteLines(root, file);
    } catch {
      continue;
    }
    for (const text of lines) {
      const line = parseLine(text);
      const data = line?.data;
      if (line?.event !== "step.done" || line.job_id !== jobKey || data?.["attempt_id"] !== attemptId) continue;
      if (!line.result.endsWith(": passed")) continue;
      // The last line of a step wins: a step that ran again after a restart recorded the newer facts.
      found.set(String(data["step"]), data);
    }
  }
  return found;
}

const numberOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function checksOf(data: Data | undefined): CardFacts["checks"] {
  const names = data?.["checks"];
  if (typeof names !== "string" || names === "") return undefined;
  const times = String(data?.["check_ms"] ?? "").split(",");
  return names.split(",").map((name, index) => {
    const ms = times[index] === undefined || times[index] === "" ? undefined : Number(times[index]);
    return { name, ms: numberOf(ms) };
  });
}

function gateOf(data: Data | undefined): CardFacts["gate"] {
  const status = data?.["gate_status"];
  const sha = data?.["sha"];
  return typeof status === "string" && typeof sha === "string" ? { status, sha } : undefined;
}

/** The last candidate before this one that failed or was interrupted: its findings went into this candidate's brief. */
export function earlierAttempt({ services, job }: Pick<JobRun, "services" | "job">, attempt: Attempt): Attempt | undefined {
  return services.store.attempts
    .ofJob(job.key)
    .findLast(({ number, status }) => number < attempt.number && (status === "failed" || status === "killed"));
}

/** The candidate commit of an attempt, from its `fix` step line, or undefined when the log does not hold it. */
export function candidateShaOf({ services, job }: Pick<JobRun, "services" | "job">, attempt: Attempt): string | undefined {
  try {
    const sha = attemptSteps(services.folders.runs, job.key, attempt.id).get("fix")?.["sha"];
    return typeof sha === "string" ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** What the store keeps: the job, its attempt, its review and the switch. Each part that fails is left out. */
function storeFacts(run: JobRun): Omit<CardFacts, "guards" | "checks" | "gate"> {
  const { services, job } = run;
  const { kind, mode } = autonomyOfJob(job, services.autonomy);
  const headSha = job.candidateSha ?? "";
  const base = {
    issueKey: job.issueKey,
    rule: job.rule,
    file: job.file,
    jobFile: job.file,
    line: job.line,
    ...(services.sonarProject === undefined ? {} : { sonarProject: services.sonarProject }),
    jobKey: job.key,
    headSha,
    behaviour: job.behaviour,
    kind,
    mode,
    holdMerges: holdMergesIsOn(services.folders.state),
  };
  const attempt = job.attemptId === null ? undefined : services.store.attempts.get(job.attemptId);
  const { model, promptVersion } = services.adapters.reviewer;
  const verdict = headSha === "" ? undefined : services.store.reviews.find({ sha: headSha, model, promptVersion });
  const reasons = attempt === undefined ? 0 : services.store.findings.ofAttempt(attempt.id).filter(({ source }) => source === "reviewer").length;
  const before = attempt === undefined ? undefined : earlierAttempt(run, attempt);
  const earlierSha = before === undefined ? undefined : candidateShaOf(run, before);
  const earlier =
    before === undefined
      ? undefined
      : {
          number: before.number,
          status: before.status,
          detail: before.detail,
          findingSources: services.store.findings.ofAttempt(before.id).map(({ source }) => source),
          ...(earlierSha === undefined ? {} : { sha: earlierSha }),
        };
  const ranking = job.plannedRun === null || job.plannedRound === null ? undefined : services.store.rankings.find(job.plannedRun, job.plannedRound);
  const reason = ranking?.picks.find(({ key }) => key === job.key)?.reason;
  const planner = ranking === undefined ? undefined : ranking.result === "model" ? { ranked: "model" as const, ...(reason === undefined ? {} : { reason }) } : { ranked: "rules" as const };
  return {
    ...base,
    ...(planner === undefined ? {} : { planner }),
    fixerModel: FIXER_MODEL.model,
    ...(attempt === undefined ? {} : { attempt: { number: attempt.number, of: MAX_ATTEMPTS } }),
    ...(earlier === undefined ? {} : { earlier }),
    ...(verdict === undefined ? {} : { review: { approved: verdict.approved, model, promptVersion, reasons } }),
  };
}

/** The facts the store does not keep, from the run log. Any problem leaves them out, so their rows read "not recorded". */
function logFacts(run: JobRun): Pick<CardFacts, "guards" | "checks" | "gate" | "behaviourMs" | "behaviourNotes"> {
  const { services, job } = run;
  if (job.attemptId === null) return {};
  try {
    const steps = attemptSteps(services.folders.runs, job.key, job.attemptId);
    const verify = steps.get("verify");
    const checks = checksOf(verify);
    const gate = gateOf(steps.get("gate"));
    const behaviourMs = checksOf(steps.get("break"))?.find(({ name }) => name === "behaviour")?.ms;
    const behaviourNotes = steps.get("break")?.["behaviour_notes"];
    return {
      ...(behaviourMs === undefined ? {} : { behaviourMs }),
      ...(typeof behaviourNotes === "string" ? { behaviourNotes } : {}),
      ...(verify === undefined
        ? {}
        : {
            guards: {
              diffLines: numberOf(verify["diff_lines"]),
              files: numberOf(verify["diff_files"]),
              added: numberOf(verify["added_lines"]),
              removed: numberOf(verify["removed_lines"]),
            },
          }),
      ...(checks === undefined ? {} : { checks }),
      ...(gate === undefined ? {} : { gate }),
    };
  } catch {
    return {};
  }
}

/**
 * The decision card for the pull request of this attempt, built only from facts the crew recorded. It never throws, so
 * a fact it cannot find never blocks `open_pr`: its row reads "not recorded", and at worst the card is the first line, a
 * note and the footer.
 */
export function decisionCard(run: JobRun): string {
  const { job, services } = run;
  let facts: CardFacts = {
    issueKey: job.issueKey,
    rule: job.rule,
    file: job.file,
    jobFile: job.file,
    line: job.line,
    jobKey: job.key,
    headSha: job.candidateSha ?? "",
    behaviour: job.behaviour,
    ...autonomyOfJob(job, services.autonomy),
    holdMerges: false,
  };
  try {
    facts = { ...storeFacts(run), ...logFacts(run) };
    return pullRequestBody(facts, services.mask);
  } catch {
    try {
      return minimalCard(facts, services.mask);
    } catch {
      return "Fixes a SonarQube issue. The facts of this decision were not recorded.";
    }
  }
}
