import { FileMemoryStore, type MemoryRecord } from "@future-agi/omega-memory";
import type { Job } from "../store/jobs.js";

const REMEMBERED = new Set(["MERGED", "PARKED", "QUARANTINED"]);
/** Reasons that say something about the rule, and not about the night. */
const FAILED = new Set(["attempts_exhausted", "gate_not_ok"]);
const SEARCH_LIMIT = 100;

const ruleTag = (rule: string): string => `rule:${rule}`;

/** What became of earlier jobs, for the Planner. It is filled from SQLite, so a crash cannot lose an outcome. */
export class OutcomesMemory {
  private readonly memory: FileMemoryStore;

  constructor(file: string) {
    this.memory = new FileMemoryStore(file);
  }

  async remember(jobs: readonly Job[]): Promise<void> {
    for (const job of jobs) {
      if (!REMEMBERED.has(job.state)) continue;
      const known = (await this.outcomesOf(job.rule)).some(({ metadata }) => metadata?.["jobKey"] === job.key);
      if (known) continue;
      const outcome = job.state === "PARKED" ? `PARKED ${job.parkReason ?? ""}` : job.state;
      await this.memory.put(
        {
          scope: "global",
          kind: "episodic",
          content: `${job.rule} ended ${outcome} for job ${job.key}`,
          tags: [ruleTag(job.rule)],
          importance: 0.5,
          metadata: { jobKey: job.key, failed: job.state === "QUARANTINED" || FAILED.has(job.parkReason ?? "") },
        },
        { deduplicate: true },
      );
    }
  }

  async failuresByRule(rules: readonly string[]): Promise<Map<string, number>> {
    const failures = new Map<string, number>();
    for (const rule of new Set(rules)) {
      const outcomes = await this.outcomesOf(rule);
      failures.set(rule, outcomes.filter(({ metadata }) => metadata?.["failed"] === true).length);
    }
    return failures;
  }

  private async outcomesOf(rule: string): Promise<MemoryRecord[]> {
    const found = await this.memory.search({ text: rule, scopes: ["global"], tags: [ruleTag(rule)], limit: SEARCH_LIMIT });
    return found.map(({ record }) => record);
  }
}
