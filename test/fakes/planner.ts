import type { ModelAnswer, ModelAsk } from "../../src/adapters/types.js";
import { PICK_REASONS } from "../../src/store/rankings.js";
import type { FakeWorld } from "./world.js";

/**
 * How the fake Planner model answers. `reverse` ranks the given jobs last first, with reason codes in turn; `keep` ranks
 * them as given; `fail` is a run that ended badly; `junk` answers with text that is not one JSON object.
 */
export type FakePlannerMode = "reverse" | "keep" | "fail" | "junk";

export const FAKE_PLANNER_MODEL = "fake-profile/fake-planner";
export const FAKE_PLANNER_PROMPT = "plan-test";
export const PLANNER_TOKENS = 300;
export const PLANNER_USD_MICROS = 1_500;

interface Facts {
  readonly round: number;
  readonly jobs: readonly { readonly key: string }[];
}

/** The facts are the last paragraph of the brief, after the agent's instructions. */
export function factsOf(prompt: string): Facts {
  const last = prompt.split("\n\n").at(-1) ?? "{}";
  return JSON.parse(last) as Facts;
}

/** A fake Tirion for the Planner: it never starts a model. Each call is counted in the world's call log as `planner`. */
export function fakePlanner(world: FakeWorld, mode: FakePlannerMode, answer?: (facts: Facts) => unknown): ModelAsk {
  return {
    model: FAKE_PLANNER_MODEL,
    promptVersion: FAKE_PLANNER_PROMPT,
    ask: async (prompt): Promise<ModelAnswer> => {
      const facts = factsOf(prompt);
      world.count("planner", `round ${facts.round}`);
      const spent = { tokens: PLANNER_TOKENS, usdMicros: PLANNER_USD_MICROS };
      if (mode === "fail") return { answered: false, text: "", cause: "the Planner's model run ended with exit code 1 (failure)", ...spent };
      if (mode === "junk") return { answered: true, text: "I would start with the first job.", cause: "the model answered", ...spent };
      const keys = facts.jobs.map(({ key }) => key);
      const ordered = mode === "reverse" ? keys.toReversed() : keys;
      const body = answer?.(facts) ?? { order: ordered.map((key, index) => ({ key, reason: PICK_REASONS[index % PICK_REASONS.length] })) };
      return { answered: true, text: JSON.stringify(body), cause: "the model answered", ...spent };
    },
  };
}
