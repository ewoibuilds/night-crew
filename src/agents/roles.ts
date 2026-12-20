import type { CrewRole } from "../domain/steps.js";

export interface RoleCard {
  readonly name: string;
  readonly does: string;
  readonly never: string;
}

export const ROLES: Readonly<Record<CrewRole, RoleCard>> = {
  supervisor: {
    name: "Supervisor",
    does: "Holds the lock, runs preflight, hands out leases, enforces caps and decides when to stop.",
    never: "edit code.",
  },
  scout: {
    name: "Scout",
    does: "Reads the open issues and builds the job list.",
    never: "write anything but the job list.",
  },
  planner: {
    name: "Planner",
    does: "Ranks jobs by safety, picks the night's batch and records why.",
    never: "pick a denied path or an issue over the risk limit.",
  },
  fixer: {
    name: "Fixer",
    does: "Calls the builder in the job's own worktree with a narrow brief.",
    never: "touch main, CI, gate settings, secrets or files outside the brief.",
  },
  verifier: {
    name: "Verifier",
    does: "Runs the guards on the diff, the tests and then the quality gate.",
    never: "accept any gate value but exactly OK.",
  },
  breaker: {
    name: "Breaker",
    does: "Runs the base's own tests against the base and against the change; a test that passed before and fails now fails the attempt.",
    never: "edit code or approve anything.",
  },
  reviewer: {
    name: "Reviewer",
    does: "Gives a read-only verdict that can only veto.",
    never: "write files or approve what the mechanical checks failed.",
  },
  reporter: {
    name: "Reporter",
    does: "Writes the Morning Report from the log on every stop.",
    never: "invent numbers.",
  },
  sentinel: {
    name: "Sentinel",
    does: "Checks the crew's invariants on a timer, apart from the job loop.",
    never: "do job work.",
  },
  watchdog: {
    name: "Watchdog",
    does: "Checks the heartbeat file from a separate process.",
    never: "do job work.",
  },
};
