import type { CardFacts } from "../../src/domain/decision-card.js";

export const CARD_SHA = "3fa91c2d0b6e4c1a9f7e2b5d8c0a1e3f4b6d8a2c";

/** A job with every floor passed, as the crew records it. */
export const CARD_FACTS: CardFacts = {
  issueKey: "AZ-1",
  rule: "python:S1481",
  file: "library/module_1.py",
  jobFile: "library/module_1.py",
  line: 12,
  sonarProject: "ewoibuilds_arrow",
  jobKey: `AZ-1.python_3a_S1481.${"ab".repeat(32)}`,
  headSha: CARD_SHA,
  attempt: { number: 1, of: 2 },
  guards: { diffLines: 2, files: 1, added: 1, removed: 1 },
  checks: [
    { name: "ruff", ms: 400 },
    { name: "bandit", ms: 1_200 },
    { name: "api", ms: 800 },
    { name: "gitleaks", ms: 300 },
    { name: "pytest-3.10", ms: 14_000 },
    { name: "pytest-3.14", ms: 12_600 },
  ],
  behaviour: "held",
  gate: { status: "OK", sha: CARD_SHA },
  review: { approved: true, model: "claude-sonnet", promptVersion: "reviewer-v3", reasons: 0 },
  fixerModel: "claude-opus",
  kind: "library",
  mode: "automerge",
  holdMerges: false,
};
