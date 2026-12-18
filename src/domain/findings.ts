export const FINDING_SOURCES = ["tests", "guards", "breaker", "sonarqube", "reviewer", "fixer"] as const;

export type FindingSource = (typeof FINDING_SOURCES)[number];

export interface Finding {
  readonly source: FindingSource;
  readonly text: string;
}
