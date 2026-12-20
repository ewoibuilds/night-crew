import { accessSync, constants, statSync, type Stats } from "node:fs";
import { isAbsolute } from "node:path";
import { ROUTES, type RouteName } from "../notify/routes.js";
import type { Webhooks } from "../notify/slack.js";
import { HOST_SETTINGS } from "./host.js";

/** The git program the crew runs when NIGHTCREW_GIT is not set. Git is never looked up through PATH. */
export const DEFAULT_GIT = "/usr/bin/git";

interface Rule {
  readonly name: string;
  /** An optional setting may be left out. One that is set is checked like any other. */
  readonly required: boolean;
  readonly minLength: number;
  readonly shape?: RegExp;
  /** Hidden in every log and report line. */
  readonly secret: boolean;
  /** The value used when the setting is not set. It is checked like a value that is set. */
  readonly fallback?: string;
  /** A further check of a value of the right form. Returns a reason, never the value. */
  readonly check?: (value: string) => string | undefined;
}

/** An absolute path to an existing regular file that this process may run. Returns the reason, never the path. */
export function executableProblem(path: string): string | undefined {
  if (!isAbsolute(path)) return "must be an absolute path";
  let found: Stats | undefined;
  try {
    found = statSync(path, { throwIfNoEntry: false });
  } catch {
    return "names no file that can be reached";
  }
  if (found === undefined) return "names no file";
  if (!found.isFile()) return "is not a file";
  try {
    accessSync(path, constants.X_OK);
  } catch {
    return "is not executable";
  }
  return undefined;
}

const plainSetting = (name: string, shape: RegExp): Rule => ({ name, required: true, minLength: 1, shape, secret: false });
const token = (name: string): Rule => ({ name, required: true, minLength: 20, secret: true });
const webhook = (route: RouteName): Rule => ({
  name: ROUTES[route].variable,
  required: ROUTES[route].active,
  minLength: 40,
  shape: /^https:\/\/hooks\.slack\.com\/services\/\S+$/,
  secret: true,
});

/** A host path from `config/host.ts`. Left out, its default is used; set, it must be absolute. */
const hostPath = (name: string): Rule => ({
  name,
  required: false,
  minLength: 1,
  secret: false,
  check: (value) => (isAbsolute(value) ? undefined : "must be an absolute path"),
});
/** The names are those of .env.example, and the optional host paths, which it leaves out. */
const RULES: readonly Rule[] = [
  plainSetting("NIGHTCREW_SONAR_URL", /^https:\/\/\S+$/),
  plainSetting("NIGHTCREW_SONAR_ORG", /^\S+$/),
  plainSetting("NIGHTCREW_SONAR_PROJECT", /^\S+$/),
  token("NIGHTCREW_SONAR_TOKEN"),
  plainSetting("NIGHTCREW_GITHUB_REPO", /^[\w.-]+\/[\w.-]+$/),
  token("NIGHTCREW_GITHUB_TOKEN"),
  plainSetting("NIGHTCREW_MAIN_BRANCH", /^[\w][\w./-]*$/),
  { name: "NIGHTCREW_GIT", required: false, minLength: 1, secret: false, fallback: DEFAULT_GIT, check: executableProblem },
  // ffmpeg for the voice note. Never required: a missing ffmpeg only skips the note, so only the form is checked here.
  { name: "NIGHTCREW_FFMPEG", required: false, minLength: 1, secret: false, check: (value) => (isAbsolute(value) ? undefined : "must be an absolute path") },
  ...(Object.keys(ROUTES) as RouteName[]).map(webhook),
  ...Object.values(HOST_SETTINGS).map(hostPath),
];

/** Must be set, because nothing stands in for them. */
export const REQUIRED_VARIABLES: readonly string[] = RULES.filter(({ required }) => required).map(({ name }) => name);
/** May be left out, and then nothing is used. */
export const OPTIONAL_VARIABLES: readonly string[] = RULES.filter(({ required, fallback }) => !required && fallback === undefined).map(({ name }) => name);

const PLACEHOLDER = /changeme/i;

export interface ConfigCheck {
  readonly config: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  /** Names and reasons, never values. */
  readonly problems: readonly string[];
}

function problemWith(rule: Rule, value: string): string | undefined {
  if (value === "") return rule.required ? "is missing" : undefined;
  if (PLACEHOLDER.test(value)) return "is still the placeholder from .env.example";
  if (value.length < rule.minLength) return `is too short, ${rule.minLength} characters or more are needed`;
  if (rule.shape !== undefined && !rule.shape.test(value)) return "does not have the expected form";
  return rule.check?.(value);
}

/** Every setting with the value the crew uses: a setting that is not set takes its fallback, if it has one. */
export function checkConfig(env: NodeJS.ProcessEnv): ConfigCheck {
  const values = RULES.map((rule) => ({ rule, value: (env[rule.name]?.trim() ?? "") || (rule.fallback ?? "") }));
  const problems = values.flatMap(({ rule, value }) => {
    const problem = problemWith(rule, value);
    return problem === undefined ? [] : [`${rule.name} ${problem}`];
  });
  const owners = new Map<string, string>();
  for (const { rule, value } of values) {
    if (!rule.secret || value === "" || problemWith(rule, value) !== undefined) continue;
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

/** The Slack webhooks that are set, by route. Checked by `checkConfig`; the Watchdog uses them without the rest. */
export function slackWebhooks(env: NodeJS.ProcessEnv): Webhooks {
  const set = (Object.keys(ROUTES) as RouteName[]).flatMap((route) => {
    const value = env[ROUTES[route].variable]?.trim() ?? "";
    return value === "" ? [] : [[route, value] as const];
  });
  return Object.fromEntries(set);
}

export const missingVariables = (env: NodeJS.ProcessEnv): string[] =>
  REQUIRED_VARIABLES.filter((name) => (env[name]?.trim() ?? "") === "");
