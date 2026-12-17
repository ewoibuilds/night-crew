import { DEFAULT_STOP_LIMITS, type StopLimits } from "../process/stop-processes.js";

export interface CrewLimits {
  readonly maxJobsPerNight: number;
  readonly maxFixerRunsPerNight: number;
  readonly maxRisk: number;
  readonly maxDiffLines: number;
  readonly nightWindowMs: number;
  readonly stepTimeoutMs: number;
  readonly leaseMarginMs: number;
  readonly signalGraceMs: number;
  readonly gateTimeoutMs: number;
  readonly gatePollMs: number;
  readonly adapterTries: number;
  readonly adapterPauseMs: number;
  /** Jobs in a row that an outside service left without an answer, before the crew stops for the night. */
  readonly circuitBreaks: number;
  readonly heartbeatMs: number;
  readonly sentinelMs: number;
  readonly killSwitchPollMs: number;
  readonly stop: StopLimits;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

export const DEFAULT_LIMITS: CrewLimits = {
  maxJobsPerNight: 5,
  maxFixerRunsPerNight: 12,
  maxRisk: 3,
  maxDiffLines: 120,
  nightWindowMs: 8 * 60 * MINUTE,
  stepTimeoutMs: 30 * MINUTE,
  leaseMarginMs: 5 * MINUTE,
  signalGraceMs: 60 * SECOND,
  gateTimeoutMs: 15 * MINUTE,
  gatePollMs: 10 * SECOND,
  adapterTries: 3,
  adapterPauseMs: 2 * SECOND,
  circuitBreaks: 3,
  heartbeatMs: 5 * SECOND,
  sentinelMs: 30 * SECOND,
  killSwitchPollMs: SECOND,
  stop: DEFAULT_STOP_LIMITS,
};
