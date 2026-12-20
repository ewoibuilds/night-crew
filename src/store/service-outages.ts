import type { Database } from "./database.js";

/** The outside services whose outages the crew waits out. */
export const OUTAGE_SERVICES = ["SonarQube", "GitHub"] as const;

export type OutageService = (typeof OUTAGE_SERVICES)[number];

export const isOutageService = (value: unknown): value is OutageService => OUTAGE_SERVICES.some((service) => service === value);

/** A stretch of a night in which SonarQube or GitHub gave no answer. `endedAt` is null while it lasts. */
export interface ServiceOutage {
  readonly service: OutageService;
  readonly startedAt: string;
  readonly endedAt: string | null;
  /** Probes tried during the outage, the one that answered included. */
  readonly probes: number;
  /** The job whose step found the outage, or null when the scout or a merge check found it. */
  readonly jobKey: string | null;
  /** The reset time a rate limit named: the crew waits until then before its probe. Null for an outage with no reset time. */
  readonly resumeAt: string | null;
}

const toOutage = (row: Record<string, unknown>): ServiceOutage => ({
  service: row["service"] as OutageService,
  startedAt: String(row["started_at"]),
  endedAt: typeof row["ended_at"] === "string" ? row["ended_at"] : null,
  probes: Number(row["probes"]),
  jobKey: typeof row["job_key"] === "string" ? row["job_key"] : null,
  resumeAt: typeof row["resume_at"] === "string" ? row["resume_at"] : null,
});

/** The outages of SonarQube and GitHub, per run, so a restart of the same night still waits for them. */
export class ServiceOutages {
  constructor(private readonly db: Database) {}

  /** The outage of a service that lasts now, or of any service when none is named, the oldest first. */
  current(runId: string, service?: OutageService): ServiceOutage | undefined {
    const rows = this.db
      .prepare("SELECT * FROM service_outages WHERE run_id = ? AND ended_at IS NULL ORDER BY started_at, service")
      .all(runId)
      .map(toOutage);
    return rows.find((outage) => service === undefined || outage.service === service);
  }

  /** Starts an outage of the service unless one lasts already. Returns the new one, or undefined when one lasted. */
  begin(runId: string, service: OutageService, at: string, jobKey: string | null, resumeAt: string | null = null): ServiceOutage | undefined {
    if (this.current(runId, service) !== undefined) return undefined;
    this.db
      .prepare("INSERT INTO service_outages (run_id, service, started_at, job_key, resume_at) VALUES (?, ?, ?, ?, ?)")
      .run(runId, service, at, jobKey, resumeAt);
    return { service, startedAt: at, endedAt: null, probes: 0, jobKey, resumeAt };
  }

  /** Sets the reset time of the outage of the service that lasts, or clears it with null. */
  setResumeAt(runId: string, service: OutageService, resumeAt: string | null): void {
    this.db.prepare("UPDATE service_outages SET resume_at = ? WHERE run_id = ? AND service = ? AND ended_at IS NULL").run(resumeAt, runId, service);
  }

  /** Counts one probe of the outage that lasts. */
  noteProbe(runId: string, service: OutageService): void {
    this.db.prepare("UPDATE service_outages SET probes = probes + 1 WHERE run_id = ? AND service = ? AND ended_at IS NULL").run(runId, service);
  }

  /** Ends the outage of the service that lasts, and returns it, or undefined when none lasted. */
  end(runId: string, service: OutageService, at: string): ServiceOutage | undefined {
    const open = this.current(runId, service);
    if (open === undefined) return undefined;
    this.db.prepare("UPDATE service_outages SET ended_at = ? WHERE run_id = ? AND service = ? AND started_at = ?").run(at, runId, service, open.startedAt);
    return { ...open, endedAt: at };
  }

  ofRun(runId: string): ServiceOutage[] {
    return this.db.prepare("SELECT * FROM service_outages WHERE run_id = ? ORDER BY started_at, service").all(runId).map(toOutage);
  }
}
