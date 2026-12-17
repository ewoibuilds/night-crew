interface Rule {
  readonly name: string;
  readonly minLength: number;
  readonly shape?: RegExp;
  /** Hidden in every log and report line. */
  readonly secret: boolean;
}

const plainSetting = (name: string, shape: RegExp): Rule => ({ name, minLength: 1, shape, secret: false });
const token = (name: string): Rule => ({ name, minLength: 20, secret: true });
const webhook = (name: string): Rule => ({ name, minLength: 40, shape: /^https:\/\//, secret: true });

/** The names are those of .env.example. */
const RULES: readonly Rule[] = [
  plainSetting("NIGHTCREW_SONAR_URL", /^https:\/\/\S+$/),
  plainSetting("NIGHTCREW_SONAR_ORG", /^\S+$/),
  plainSetting("NIGHTCREW_SONAR_PROJECT", /^\S+$/),
  token("NIGHTCREW_SONAR_TOKEN"),
  plainSetting("NIGHTCREW_GITHUB_REPO", /^[\w.-]+\/[\w.-]+$/),
  token("NIGHTCREW_GITHUB_TOKEN"),
  webhook("SLACK_WEBHOOK_CRITICAL"),
  webhook("SLACK_WEBHOOK_ERRORS"),
  webhook("SLACK_WEBHOOK_ACTIVITY"),
  webhook("SLACK_WEBHOOK_REPORTS"),
  webhook("SLACK_WEBHOOK_COST"),
  webhook("SLACK_WEBHOOK_SECURITY"),
];

export const REQUIRED_VARIABLES: readonly string[] = RULES.map(({ name }) => name);

const PLACEHOLDER = /changeme/i;

export interface ConfigCheck {
  readonly config: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  /** Names and reasons, never values. */
  readonly problems: readonly string[];
}

function problemWith(rule: Rule, value: string): string | undefined {
  if (value === "") return "is missing";
  if (PLACEHOLDER.test(value)) return "is still the placeholder from .env.example";
  if (value.length < rule.minLength) return `is too short, ${rule.minLength} characters or more are needed`;
  return rule.shape === undefined || rule.shape.test(value) ? undefined : "does not have the expected form";
}

export function checkConfig(env: NodeJS.ProcessEnv): ConfigCheck {
  const values = RULES.map((rule) => ({ rule, value: env[rule.name]?.trim() ?? "" }));
  const problems = values.flatMap(({ rule, value }) => {
    const problem = problemWith(rule, value);
    return problem === undefined ? [] : [`${rule.name} ${problem}`];
  });
  const owners = new Map<string, string>();
  for (const { rule, value } of values) {
    if (!rule.secret || problemWith(rule, value) !== undefined) continue;
    const owner = owners.get(value);
    if (owner === undefined) owners.set(value, rule.name);
    else problems.push(`${rule.name} has the same value as ${owner}, and every connection needs its own`);
  }
  return {
    config: Object.fromEntries(values.map(({ rule, value }) => [rule.name, value])),
    secrets: values.filter(({ rule, value }) => rule.secret && value !== "").map(({ value }) => value),
    problems,
  };
}

export const missingVariables = (env: NodeJS.ProcessEnv): string[] =>
  REQUIRED_VARIABLES.filter((name) => (env[name]?.trim() ?? "") === "");
