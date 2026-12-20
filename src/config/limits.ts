import { DEFAULT_STOP_LIMITS, type StopLimits } from "../process/stop-processes.js";

/** What one night may use. Each is spread over the night's window, so it cannot run out in the first hours. */
export interface PerNightLimits {
  readonly jobs: number;
  readonly fixerRuns: number;
  readonly pullRequests: number;
  readonly merges: number;
}

/** The fixed rules of the verdict in the Morning Report. */
export interface ValueRules {
  /** The largest share of the night's tokens that may go to jobs that did not merge, for a night that was worth it. */
  readonly maxWastedShare: number;
}

export interface CrewLimits {
  readonly perNight: PerNightLimits;
  /** How long the crew waits before it scouts again, after a scout and plan found no job that may be done. */
  readonly idleRescanMs: number;
  readonly value: ValueRules;
  readonly maxRisk: number;
  readonly maxDiffLines: number;
  readonly nightWindowMs: number;
  readonly stepTimeoutMs: number;
  readonly leaseMarginMs: number;
  readonly signalGraceMs: number;
  readonly gateTimeoutMs: number;
  readonly gatePollMs: number;
  /**
   * Once every check on the tested head has passed, the crew waits this long, at most until the gate timeout ends, and
   * reads the list again. A run that appeared or changed meanwhile is waited for.
   */
  readonly checksSettleMs: number;
  readonly adapterTries: number;
  readonly adapterPauseMs: number;
  /** Jobs in a row that an outside service left without a usable answer, before the crew cools down. */
  readonly circuitBreaks: number;
  /** How long the crew starts no job after `circuitBreaks` jobs in a row, never past the window. Then the count starts again. */
  readonly circuitCooldownMs: number;
  /** Jobs in a row that park because Tirion denied a permission, before the crew stops as `fatal`. */
  readonly deniedInARow: number;
  /** Pauses before the scout and plan try again after an outside service gave no answer. The last one repeats. */
  readonly scoutRetryMs: readonly number[];
  /** While the model cannot be reached, the crew starts no job and probes the model once every this many ms. */
  readonly modelProbeMs: number;
  /**
   * While SonarQube or GitHub gives no answer, the crew starts no job and probes the service after each of these pauses,
   * with jitter. The last one repeats.
   */
  readonly serviceProbeMs: readonly number[];
  readonly heartbeatMs: number;
  readonly sentinelMs: number;
  /** How often the Sentinel writes `crew.alive`, so that a quiet stretch still has lines in the log. */
  readonly aliveMs: number;
  readonly killSwitchPollMs: number;
  readonly stop: StopLimits;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** What one Tirion run may use. Tirion enforces them itself, and stops with its own classification. */
export interface TirionLimits {
  readonly maxModelRequests: number;
  readonly timeoutSeconds: number;
}

export const FIXER_TIRION_LIMITS: TirionLimits = { maxModelRequests: 60, timeoutSeconds: 20 * 60 };

export const REVIEWER_TIRION_LIMITS: TirionLimits = { maxModelRequests: 10, timeoutSeconds: 5 * 60 };

/** The Planner's ranking of one round: a short answer with no tools, so two model requests and two minutes are plenty. */
export const PLANNER_TIRION_LIMITS: TirionLimits = { maxModelRequests: 2, timeoutSeconds: 2 * 60 };

/** The probe of the model: one model request at most, in a throwaway folder. */
export const MODEL_PROBE_TIRION_LIMITS: TirionLimits = { maxModelRequests: 1, timeoutSeconds: 2 * 60 };

/** Seconds each Verifier check may run. Bandit and pytest run twice, and together they stay inside one step's time. */
export interface CheckTimeouts {
  readonly ruff: number;
  readonly bandit: number;
  readonly api: number;
  readonly gitleaks: number;
  readonly pytest: number;
  /** Each of the Breaker's runs of the base's tests, the same size as the pytest check. */
  readonly behaviour: number;
}

const PYTEST_SECONDS = 10 * 60;

export const CHECK_TIMEOUT_SECONDS: CheckTimeouts = { ruff: 60, bandit: 120, api: 120, gitleaks: 60, pytest: PYTEST_SECONDS, behaviour: PYTEST_SECONDS };

/** How long the crew waits past Tirion's own timeout before it stops the process itself. */
export const TIRION_GRACE_MS = MINUTE;

export const DEFAULT_LIMITS: CrewLimits = {
  perNight: { jobs: 36, fixerRuns: 72, pullRequests: 25, merges: 15 },
  idleRescanMs: 30 * MINUTE,
  value: { maxWastedShare: 0.5 },
  maxRisk: 3,
  maxDiffLines: 120,
  nightWindowMs: 8 * 60 * MINUTE,
  stepTimeoutMs: 30 * MINUTE,
  leaseMarginMs: 5 * MINUTE,
  signalGraceMs: 60 * SECOND,
  gateTimeoutMs: 15 * MINUTE,
  gatePollMs: 10 * SECOND,
  checksSettleMs: 30 * SECOND,
  adapterTries: 3,
  adapterPauseMs: 2 * SECOND,
  circuitBreaks: 3,
  circuitCooldownMs: 20 * MINUTE,
  deniedInARow: 3,
  scoutRetryMs: [1 * MINUTE, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE, 15 * MINUTE],
  modelProbeMs: 10 * MINUTE,
  serviceProbeMs: [1 * MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE],
  heartbeatMs: 5 * SECOND,
  sentinelMs: 30 * SECOND,
  aliveMs: 5 * MINUTE,
  killSwitchPollMs: SECOND,
  stop: DEFAULT_STOP_LIMITS,
};
