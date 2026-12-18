/** The model a Tirion role runs, and the provider profile that reaches it. */
export interface ModelChoice {
  readonly providerProfile: string;
  readonly model: string;
}

export interface FixerModel extends ModelChoice {
  readonly effort: "low" | "medium" | "high";
}

export interface ReviewerModel extends ModelChoice {
  /** Changes whenever the Reviewer's brief or schema changes, so that a stored verdict is never served to a new prompt. */
  readonly promptVersion: string;
}

export const FIXER_MODEL: FixerModel = { providerProfile: "claude-plan", model: "claude-opus-5-5", effort: "high" };

export const REVIEWER_MODEL: ReviewerModel = { providerProfile: "claude-plan", model: "claude-sonnet-5-5", promptVersion: "review-3" };
