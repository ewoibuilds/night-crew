/**
 * Patterns for values from the log, the store or a service, and the links built from them. A link is built only from
 * values that fit their pattern and from the crew's settings; a value that does not fit leaves its link out.
 */

export const RULE = /^[A-Za-z0-9:_-]{1,40}$/;
export const ISSUE = /^[A-Za-z0-9_:-]{1,60}$/;
export const SHA = /^[0-9a-f]{7,64}$/;
/** A rule with a page on rules.sonarsource.com: its language and its RSPEC number. */
export const RULE_PAGE = /^([a-z]+):S([0-9]+)$/;
export const PROJECT = /^[A-Za-z0-9_.:-]{1,100}$/;
/** `owner/name` of the fork, as the GitHub settings accept it. */
export const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/u;

export const SONARCLOUD_ISSUES = "https://sonarcloud.io/project/issues";
export const SONARCLOUD_SUMMARY = "https://sonarcloud.io/summary/new_code";
export const RULES_SITE = "https://rules.sonarsource.com";
export const GITHUB = "https://github.com";

/** The only hosts a report links to. */
export const LINK_HOSTS: ReadonlySet<string> = new Set(["github.com", "sonarcloud.io", "rules.sonarsource.com"]);

/** The crew's settings a link may use. A setting that is missing or does not fit its pattern gives no link. */
export interface LinkSettings {
  /** NIGHTCREW_GITHUB_REPO: `owner/name` of the fork. */
  readonly githubRepo?: string;
  /** NIGHTCREW_SONAR_PROJECT. */
  readonly sonarProject?: string;
}

/** Only the settings that are set. */
export const linkSettingsOf = ({ githubRepo, sonarProject }: { readonly githubRepo?: string | undefined; readonly sonarProject?: string | undefined }): LinkSettings => ({
  ...(githubRepo === undefined || githubRepo === "" ? {} : { githubRepo }),
  ...(sonarProject === undefined || sonarProject === "" ? {} : { sonarProject }),
});

const fits = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

/** A pull request number: a whole number from 1. */
export const prNumberOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;

const repoOf = (settings: LinkSettings): string | undefined => {
  const repo = settings.githubRepo;
  return fits(repo, REPO) && !repo.split("/").some((part) => part === "." || part === "..") ? repo : undefined;
};

/** The issue on SonarQube Cloud, when the project and the issue key fit their patterns. */
export function issueUrl(project: unknown, issue: unknown): string | undefined {
  if (!fits(project, PROJECT) || !fits(issue, ISSUE)) return undefined;
  return `${SONARCLOUD_ISSUES}?id=${encodeURIComponent(project)}&open=${encodeURIComponent(issue)}`;
}

/** The rule's page on rules.sonarsource.com, when the rule fits its pattern and has a page. */
export function rulePageUrl(rule: unknown): string | undefined {
  if (!fits(rule, RULE)) return undefined;
  const page = RULE_PAGE.exec(rule);
  return page === null ? undefined : `${RULES_SITE}/${page[1] ?? ""}/RSPEC-${page[2] ?? ""}/`;
}

export function pullRequestUrl(settings: LinkSettings, pr: unknown): string | undefined {
  const repo = repoOf(settings);
  const number = prNumberOf(pr);
  return repo === undefined || number === undefined ? undefined : `${GITHUB}/${repo}/pull/${number}`;
}

/** The pull request's page on SonarQube Cloud, when the project and the number fit their patterns. */
export function sonarPullRequestUrl(project: unknown, pr: unknown): string | undefined {
  const number = prNumberOf(pr);
  if (!fits(project, PROJECT) || number === undefined) return undefined;
  return `${SONARCLOUD_SUMMARY}?id=${encodeURIComponent(project)}&pullRequest=${number}`;
}

/** A check run on the fork, when its id is a whole number from 1. */
export function checkRunUrl(settings: LinkSettings, id: unknown): string | undefined {
  const repo = repoOf(settings);
  const number = prNumberOf(id);
  return repo === undefined || number === undefined ? undefined : `${GITHUB}/${repo}/runs/${number}`;
}

export function commitUrl(settings: LinkSettings, sha: unknown): string | undefined {
  const repo = repoOf(settings);
  return repo === undefined || !fits(sha, SHA) ? undefined : `${GITHUB}/${repo}/commit/${sha}`;
}

/** The first seven characters of a commit that fits its pattern, else undefined. */
export const shortShaOf = (sha: unknown): string | undefined => (fits(sha, SHA) ? sha.slice(0, 7) : undefined);

/**
 * A last check before a link is printed: https, one of the three hosts, a GitHub link only into the fork, and no
 * character that could end the link or start markup in Markdown, HTML or Slack.
 */
export function isAllowedLink(url: string, settings: LinkSettings = {}): boolean {
  if (!/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~/?=&%:-]*$/u.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
  if (!LINK_HOSTS.has(parsed.hostname)) return false;
  if (parsed.hostname !== "github.com") return true;
  const repo = repoOf(settings);
  return repo !== undefined && parsed.pathname.startsWith(`/${repo}/`);
}
