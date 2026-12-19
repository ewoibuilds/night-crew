/** What a rule asks for, in plain words, for the people who read the report. */
export const RULE_WORDS: Readonly<Record<string, string>> = {
  "python:S1192": "the same text written out several times",
  "python:S6546": "an old-style typing.Union hint",
  "python:S5778": "a test that expects an error from more than one call",
  "python:S3776": "a function too complex to follow",
  "python:S1135": "a TODO left in the code",
  "python:S1134": "a FIXME left in the code",
  "python:S8714": "a test using try and fail() instead of a dedicated assertion",
  "python:S117": "a variable name that breaks the naming convention",
  "python:S3415": "an assertion with expected and actual swapped",
  "python:S5843": "a regular expression too complicated to read",
  "python:S6397": "a one-character class in a regular expression",
  "python:S7492": "a list built inside any() or all()",
  "python:S8786": "a regular expression that can backtrack badly",
  "python:S5863": "an assertion that compares a value with itself",
  "python:S5720": "a method missing self",
  "python:S125": "commented-out code",
  "python:S1871": "two branches that do exactly the same thing",
  "python:S1481": "an unused local variable",
};

/** The rule's plain words, or the rule id itself for any other rule. */
export const ruleWords = (rule: string): string => (Object.hasOwn(RULE_WORDS, rule) ? (RULE_WORDS[rule] ?? rule) : rule);
