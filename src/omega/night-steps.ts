import { plan } from "../agents/planner.js";
import { scout, type ScoutReport } from "../agents/scout.js";
import { jobKey } from "../domain/job-key.js";
import { passed } from "../domain/step-result.js";
import { NIGHT_STEPS, STEP_ROLES, type CrewRole, type NightStep } from "../domain/steps.js";
import { saveHandoff } from "./agent-handoff.js";
import { runRole } from "./runtime.js";
import { saveUpdate } from "./save-step.js";
import { nightThread, timeOf, type CrewServices } from "./services.js";

type StepCounts = Readonly<Record<string, number | string>>;

/** Does one step of the night unless it is already committed, with the same message and acknowledgement as job steps. */
async function nightStep(
  services: CrewServices,
  { step, round }: { readonly step: NightStep; readonly round: number },
  sender: CrewRole,
  work: (startedAt: string) => Promise<(() => StepCounts | void) | undefined>,
): Promise<boolean> {
  const { store, journal, mailbox, limits, runId } = services;
  const thread = nightThread(runId, round);
  if (store.deliveries.isDone(thread, step)) return false;
  const reason = step === "scout" ? "round_started" : "issues_found";
  const delivery = store.transaction(() =>
    store.deliveries.ensure(thread, step, sender, timeOf(services), (created) => saveHandoff(journal, created, reason, undefined, { round })),
  );
  journal.publish();
  await mailbox.send(delivery);
  await mailbox.claim(delivery, limits.stepTimeoutMs + limits.leaseMarginMs);
  const saveWork = await runRole(STEP_ROLES[step], () => work(delivery.createdAt));
  // A stop cut the step short. It stays open and runs again from its start.
  if (saveWork === undefined) return false;
  store.transaction(() => {
    const counts = saveWork() ?? {};
    store.deliveries.finish(thread, timeOf(services));
    store.runs.countCheckpoint(services.startId);
    const number = NIGHT_STEPS.indexOf(step) + 1;
    journal.save({
      agent: STEP_ROLES[step],
      event: "step.done",
      result: `${step}: passed`,
      data: { ...counts, step, number, of: NIGHT_STEPS.length, round },
    });
  });
  journal.publish();
  return true;
}

/** One line per issue that already has a pull request, naming the job and the pull request that cover it. */
function saveKnown({ journal }: CrewServices, known: ScoutReport["known"], round: number): void {
  for (const { facts, cover } of known) {
    const pr = cover.prNumber === null ? "a pull request" : `pull request ${cover.prNumber}`;
    journal.save({
      agent: "scout",
      event: "scout.known",
      result: `issue ${facts.issueKey} already has ${pr} (job ${cover.job.key}, ${cover.job.state}), no new job`,
      data: {
        issue: facts.issueKey,
        job: cover.job.key,
        state: cover.job.state,
        pr: cover.prNumber,
        ...(cover.asked === undefined ? {} : { github: cover.asked }),
        file: facts.file,
        rule: facts.rule,
        file_hash: facts.fileHash,
        round,
      },
    });
  }
}

function saveJobList(services: CrewServices, { issues, known, openIssues }: ScoutReport, round: number): StepCounts {
  const { store, journal } = services;
  saveKnown(services, known, round);
  for (const facts of issues) {
    const key = jobKey(facts);
    if (!store.jobs.insert(key, facts, "scout", timeOf(services))) continue;
    journal.save({
      jobId: key,
      agent: "scout",
      event: "job.state",
      result: "DISCOVERED",
      data: { state: "DISCOVERED", from: null, note: "issue found", file: facts.file, rule: facts.rule, issue: facts.issueKey, severity: facts.severity },
    });
  }
  journal.save({
    agent: "scout",
    event: "sonar.count",
    result: openIssues === undefined ? "not read" : `${openIssues} open`,
    data: { when: "before", open: openIssues ?? null, round },
  });
  return { already_has_pr: known.length };
}

/** Undefined when the crew was stopped while the model ranked: the step stays open and runs again. */
async function planRound(services: CrewServices, round: number): Promise<StepCounts | undefined> {
  const planned = await plan(services, round);
  if (planned === undefined) return undefined;
  const { decisions, waitingForFile, waitingForRoom, secondCandidates, ranking } = planned;
  for (const { job, to, rank, note, kind, mode } of decisions) {
    const planned = to === "PLANNED" ? { plannedRun: services.runId, plannedRound: round } : {};
    const result = passed(note, { details: { rank, planNote: note, changeKind: kind, autonomyMode: mode, ...planned } });
    await saveUpdate(services, { job, actor: "planner", result, to });
  }
  return {
    planned: decisions.filter(({ to }) => to === "PLANNED").length,
    waiting_for_file: waitingForFile,
    waiting_for_room: waitingForRoom,
    second_candidate: secondCandidates,
    ranked_by: ranking.result,
  };
}

export async function scoutAndPlan(services: CrewServices, round: number): Promise<void> {
  const { hooks, mailbox, stop } = services;
  // A stop asked before the round's first step starts no new step.
  if (stop.drain.aborted) return;
  const scouted = await nightStep(services, { step: "scout", round }, "supervisor", async (startedAt) => {
    const report = await scout(services, startedAt);
    return report === undefined ? undefined : () => saveJobList(services, report, round);
  });
  if (scouted) {
    await hooks.reached("state:DISCOVERED");
    await hooks.reached(`round:scouted:${round}`);
    await mailbox.acknowledgeDone();
  }
  if (stop.drain.aborted) return;
  const planned = await nightStep(services, { step: "plan", round }, "scout", async () => {
    const counts = await planRound(services, round);
    return counts === undefined ? undefined : () => counts;
  });
  if (planned) await mailbox.acknowledgeDone();
}
