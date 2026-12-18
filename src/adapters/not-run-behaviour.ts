import type { BehaviourCheck, BehaviourVerdict } from "./types.js";

/** The Breaker is report-only until it is built: it says plainly that it did not run, and never claims a proof. */
export class NotRunBehaviour implements BehaviourCheck {
  async compare(): Promise<{ readonly verdict: BehaviourVerdict; readonly notes: string }> {
    return { verdict: "not_run", notes: "the behaviour check is not built yet" };
  }
}
