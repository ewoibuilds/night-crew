/**
 * The morning briefing: the crew's agents handing over the night shift, each in its own voice. Kokoro reads it offline
 * when the voice venv, its model files and `voice/speak.py` are there (see kokoro.ts); otherwise ffmpeg's `flite`
 * filter reads it; when both fail, it is skipped. Best effort only: a skipped briefing is one reason in the log, the
 * report stands, and the stop goes on. Every program is run by its absolute path, with an argument array and never a
 * shell, through `nice`, with a time limit, a bare environment, and its output discarded.
 */
import { spawn } from "node:child_process";
import { chmodSync, renameSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { executableProblem } from "../config/env.js";
import type { LinkSettings } from "../domain/links.js";
import { readEvents } from "../runlog/log-files.js";
import type { Mask } from "../runlog/mask.js";
import { FILE_MODE, writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";
import { CREW_NAME } from "./crew-name.js";
import { KOKORO_TIMEOUT_MS, kokoroProblem, NICE, speakWithKokoro, type KokoroSetup } from "./kokoro.js";
import { reportFacts, reportFiles, writeNightPage, type ReportFacts } from "./morning-report.js";
import { operatorNoteOption } from "./operator-notes.js";
import { closingLine, type ClosingFacts } from "./night-charts.js";
import { NOTHING_NEEDS_YOU, type CrewTally } from "./night-story.js";
import { plural } from "./plain.js";
import { ruleWords } from "./rule-words.js";
import { NOTHING_TO_RANK, PICK_REASON_WORDS } from "../store/rankings.js";

export { NICE } from "./kokoro.js";

/** The ffmpeg the crew runs when NIGHTCREW_FFMPEG is not set. It is never looked up through PATH. */
export const DEFAULT_FFMPEG = "/usr/bin/ffmpeg";
export const CALL_TIMEOUT_MS = 60_000;
export const MAX_SCRIPT_CHARS = 900;
export const MIN_LINES = 5;
export const MAX_LINES = 8;
/** A line longer than this is cut at a word. */
const MAX_LINE_CHARS = 240;
/** A spoken headline longer than this is cut to its first clause; the transcript keeps all of it. */
export const MAX_HEADLINE_CHARS = 160;
/** The flite voices, one per agent in the order they first speak, reused in turn. */
export const VOICES = ["kal", "slt", "rms", "awb"] as const;
export const SAMPLE_RATE = "16000";

/**
 * Each agent's Kokoro voice, by the name it speaks under, fixed so the team always sounds the same. The Fixer speaks as
 * Tirion; the Reviewer, also Tirion, speaks as the Reviewer. `voice/speak.py` allows these voices only.
 */
export const AGENT_VOICES = {
  Reporter: "af_heart",
  Scout: "am_michael",
  Planner: "am_eric",
  Tirion: "bm_george",
  Reviewer: "bf_emma",
  Verifier: "am_adam",
  Breaker: "am_puck",
  Supervisor: "af_bella",
  Watchdog: "bm_lewis",
  Sentinel: "bf_isabella",
} as const;
export type Agent = keyof typeof AGENT_VOICES;
/** The silence between two lines, and the pace of every voice. */
export const PAUSE_MS = 350;
export const SPEED = 1;

export interface VoiceLine {
  readonly agent: Agent;
  readonly voice: (typeof VOICES)[number];
  /** Letters, digits, spaces and `. , : ' -` only. */
  readonly text: string;
  /** The line in full for the transcript, when the spoken text was cut short. */
  readonly full?: string;
}

export interface RunOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface RunOutcome {
  readonly ok: boolean;
  readonly timedOut: boolean;
  /** The exit code, or undefined when the program did not start or was killed. */
  readonly code?: number;
  /** Set when the program could not be started. */
  readonly startError?: string;
}

/** Runs one program with an argument array, never through a shell. */
export type ProgramRunner = (program: string, args: readonly string[], options: RunOptions) => Promise<RunOutcome>;

export interface VoiceDeps {
  readonly run: ProgramRunner;
  /** The absolute path of ffmpeg: NIGHTCREW_FFMPEG, or /usr/bin/ffmpeg. */
  readonly ffmpeg?: string;
  /** Says why a program cannot be run, or undefined. By default an absolute path to an executable file. */
  readonly problemWith?: (path: string) => string | undefined;
  /** The time limit of one ffmpeg call. */
  readonly timeoutMs?: number;
  /** Where the Kokoro engine's parts are. Without it, flite reads the briefing. */
  readonly kokoro?: KokoroSetup;
  /** The time limit of the one Kokoro call: 5 minutes by default. */
  readonly kokoroTimeoutMs?: number;
}

export type VoiceEngine = "kokoro" | "flite";

/** `kokoro` says why Kokoro did not read a briefing that flite read, when Kokoro was set up. */
export type VoiceResult =
  | { readonly result: "written"; readonly wav: string; readonly transcript: string; readonly engine: VoiceEngine; readonly kokoro?: string }
  | { readonly result: "skipped"; readonly reason: string };

/** Rule ids, such as python:S1481, read as their plain words. */
const RULE_ID = /\b[a-z][a-z0-9]*:S\d+\b/gu;
/** A run of the characters a path is made of: letters, digits, _, ., - and /. Files are found in it in code. */
const PATH_RUN = /[\w./-]+/gu;
const LETTER = /^[A-Za-z]$/u;
const LETTER_OR_DIGIT = /^[A-Za-z0-9]$/u;
const NOT_SPOKEN = /[^A-Za-z0-9 .,:'-]+/gu;
const TRAILING_MARKS = new Set([" ", ".", ",", ":", "'", "-"]);

/** The text without the spaces and . , : ' - at its end. */
function trimTrailingMarks(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING_MARKS.has(text[end - 1] ?? "")) end -= 1;
  return text.slice(0, end);
}

/**
 * Each run of white space and semicolons that holds a semicolon becomes ", ", so the clause break it marks is never
 * lost: the parts between semicolons lose the white space next to a semicolon, and empty parts inside are dropped.
 */
function semicolonsAsCommas(text: string): string {
  const parts = text.split(";");
  if (parts.length === 1) return text;
  const inner = parts.slice(1, -1).map((part) => part.trim()).filter((part) => part !== "");
  return [(parts[0] ?? "").trimEnd(), ...inner, (parts.at(-1) ?? "").trimStart()].join(", ");
}

interface FileName {
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly extension: string;
}

/** The end of the extension after the dot at index dot: a letter, at most 7 more letters or digits, then no _. Else -1. */
function extensionEnd(run: string, dot: number): number {
  if (!LETTER.test(run[dot + 1] ?? "")) return -1;
  let end = dot + 2;
  while (end < run.length && LETTER_OR_DIGIT.test(run[end] ?? "")) end += 1;
  return end - dot - 1 <= 8 && run[end] !== "_" ? end : -1;
}

/** The last dot in run[from, to) after its first character that starts an extension, or -1. */
function lastExtensionDot(run: string, from: number, to: number): number {
  for (let dot = to - 1; dot > from; dot -= 1) if (run[dot] === "." && extensionEnd(run, dot) > 0) return dot;
  return -1;
}

/**
 * The file names in a run of path characters, such as core.py in arrow/core.py, found from the left. A match starts
 * as early as it can and takes as many folders as it can; the name does not start with a dot and takes the last dot
 * that starts an extension. Every step looks at each character a fixed number of times.
 */
function fileNamesIn(run: string): FileName[] {
  // The parts between slashes, each with where it starts and ends and its last dot that starts an extension.
  const segments: { readonly start: number; readonly end: number; readonly lastDot: number }[] = [];
  let from = 0;
  for (const part of run.split("/")) {
    segments.push({ start: from, end: from + part.length, lastDot: lastExtensionDot(run, from, from + part.length) });
    from += part.length + 1;
  }
  const fileFrom = (start: number, dot: number): FileName => ({ start, end: extensionEnd(run, dot), name: run.slice(start, dot), extension: run.slice(dot + 1, extensionEnd(run, dot)) });
  const fileAtStart = ({ start, lastDot }: { start: number; lastDot: number }): boolean => lastDot > start && run[start] !== ".";
  // For each part, the last later part whose start holds a file name, reached through folders that are not empty.
  const reach: (number | undefined)[] = segments.map(() => undefined);
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    const { start, end } = segments[index] ?? { start: 0, end: 0 };
    const next = segments[index + 1];
    if (start === end || next === undefined) continue;
    reach[index] = reach[index + 1] ?? (fileAtStart(next) ? index + 1 : undefined);
  }
  const found: FileName[] = [];
  let index = 0;
  let at = 0;
  while (index < segments.length) {
    const segment = segments[index] ?? { start: run.length, end: run.length, lastDot: -1 };
    const target = reach[index];
    const folders = target === undefined ? undefined : segments[target];
    if (at < segment.end && target !== undefined && folders !== undefined) {
      found.push({ ...fileFrom(folders.start, folders.lastDot), start: at });
      index = target;
      at = extensionEnd(run, folders.lastDot);
      continue;
    }
    while (at < segment.lastDot && run[at] === ".") at += 1;
    if (at < segment.lastDot) {
      found.push(fileFrom(at, segment.lastDot));
      at = extensionEnd(run, segment.lastDot);
      continue;
    }
    index += 1;
    at = segments[index]?.start ?? run.length;
  }
  return found;
}

/** A run of path characters with each file name read out, its folders dropped and each dot read as "dot". */
function spokenFileNames(run: string): string {
  let spoken = "";
  let from = 0;
  for (const { start, end, name, extension } of fileNamesIn(run)) {
    spoken += `${run.slice(from, start)} ${name.replaceAll(".", " dot ")} dot ${extension} `;
    from = end;
  }
  return spoken + run.slice(from);
}

/** A line reduced to what is read out: file paths become their name with the dot read, rule ids their words. */
export function speakable(text: string): string {
  const spoken = semicolonsAsCommas(
    text.replace(PATH_RUN, spokenFileNames).replace(RULE_ID, (rule) => {
      const words = ruleWords(rule);
      return words === rule ? ` rule ${rule.slice(rule.indexOf(":") + 1)} ` : ` ${words} `;
    }),
  )
    .replace(NOT_SPOKEN, " ")
    .replace(/\s+/gu, " ")
    .replace(/ ([.,:])/gu, "$1")
    .trim();
  if (spoken.length <= MAX_LINE_CHARS) return spoken;
  const cut = spoken.slice(0, MAX_LINE_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${trimTrailingMarks(space > 40 ? cut.slice(0, space) : cut)}.`;
}

const capital = (text: string): string => (text === "" ? text : `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`);

/**
 * A headline as it is read out: whole when it is at most 160 characters spoken, else its first clause, which ends at
 * the first semicolon or, with none, at the first comma after the opening words ("Quiet night, nobody woken: "). A
 * first clause that is still too long is cut at a word.
 */
export function spokenHeadline(headline: string): string {
  const whole = speakable(headline);
  if (whole.length <= MAX_HEADLINE_CHARS) return whole;
  const opening = headline.indexOf(": ");
  const at = [headline.indexOf(";"), headline.indexOf(",", opening < 0 ? 0 : opening)].find((index) => index > 0);
  const clause = speakable(at === undefined ? headline : headline.slice(0, at));
  if (clause.length <= MAX_HEADLINE_CHARS) return `${trimTrailingMarks(clause)}.`;
  const cut = clause.slice(0, MAX_HEADLINE_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${trimTrailingMarks(space > 40 ? cut.slice(0, space) : cut)}.`;
}

/** The Supervisor's sign-off when nothing needs a person: the calm closing line, said for the ear. */
export const CALM_SIGN_OFF = "Nothing needs you this morning. Go get a coffee.";

/**
 * The Supervisor's sign-off, from the closing line and so from the same flags as the headline: the calm words only when
 * nothing needs a person, otherwise the closing line itself, which counts the things to check and names the first.
 */
export function spokenClosing(facts: ClosingFacts): string {
  const closing = closingLine(facts);
  return closing === NOTHING_NEEDS_YOU ? CALM_SIGN_OFF : closing;
}

const times = (count: number): string => (count === 1 ? "once" : `${count} times`);

/**
 * Each role's handover in its own words, written to be heard: first person, short sentences, numbers as figures. The
 * figures are the ones the written sign-offs show (`NightStory.crewTally`), in the same order.
 */
export function handoverLines({ scout, planner, fixer, reviewer, breaker, verifier, supervisor, watchdog }: CrewTally): [Agent, string][] {
  const lines: [Agent, string][] = [];
  if (scout !== undefined) {
    const picked = scout.picked === undefined ? undefined : `${scout.picked === 0 ? "none" : scout.picked} worth doing`;
    if (scout.open === undefined) lines.push(["Scout", `Scout here. I read the open issues, but their count was not recorded.${picked === undefined ? "" : ` I picked ${picked}.`}`]);
    else lines.push(["Scout", `Scout here. I read ${plural(scout.open, "open issue")}${picked === undefined ? "" : ` and picked ${picked}`}.`]);
  }
  if (planner?.first !== undefined) {
    const { ranked, first } = planner;
    lines.push(["Planner", `Planner. I ranked ${plural(ranked, "job")} with the model and put ${ruleWords(first.rule)} first, because ${PICK_REASON_WORDS[first.reason]}.`]);
  } else if (planner !== undefined) {
    lines.push(["Planner", `Planner. I ranked by the rules only, because ${planner.rulesOnly?.reason ?? NOTHING_TO_RANK}.`]);
  }
  if (fixer !== undefined) lines.push(["Tirion", `Tirion. ${plural(fixer.attempts, "attempt")}, ${fixer.passed === 0 ? "none" : fixer.passed} passed every check.`]);
  if (reviewer !== undefined) {
    const { reviewed, refused } = reviewer;
    const verdict = refused === 0 ? "turned none down." : `turned ${refused} down. I stand by ${refused === 1 ? "that" : refused === 2 ? "both" : `all ${refused}`}.`;
    lines.push(["Reviewer", `Reviewer. I looked at ${plural(reviewed, "candidate")} and ${verdict}`]);
  }
  if (breaker !== undefined && breaker.ran > 0) {
    const broken = breaker.broken ?? 0;
    const broke = broken === 0 ? "" : ` ${broken} broke a test that passed before, so ${broken === 1 ? "it" : "they"} failed.`;
    lines.push(["Breaker", `Breaker. I ran the base's tests against the change for ${plural(breaker.ran, "candidate")}.${broke}`]);
  }
  else if (breaker !== undefined) lines.push(["Breaker", `Breaker. No behaviour check ran for ${plural(breaker.steps, "candidate")}, so I claim none.`]);
  if (verifier !== undefined) lines.push(["Verifier", `Verifier. I read the SonarQube gate on ${plural(verifier.commits, "exact commit")}.`]);
  if (supervisor !== undefined) lines.push(["Supervisor", `Supervisor. I merged ${plural(supervisor.merged, "pull request")}${supervisor.held > 0 ? ` and held ${supervisor.held} for you` : ""}.`]);
  if (watchdog !== undefined && watchdog.down > 0) lines.push(["Watchdog", `Watchdog. I found the crew down ${times(watchdog.down)} and wrote it in the log.`]);
  else if (watchdog !== undefined) lines.push(["Watchdog", "Watchdog. Nothing to report, which is the point."]);
  return lines;
}

const total = (lines: readonly { readonly text: string }[]): number => lines.map(({ text }) => text).join("\n").length;

type DraftLine = { agent: Agent; text: string; full?: string };

/**
 * 5 to 8 short lines, each read by one agent: the Reporter's greeting and the headline, each role's handover and the
 * Supervisor's sign-off (the same flags as the headline), at most 900 characters in all. Handovers are dropped from the
 * end until it fits. Values are masked before they are reduced. A long headline is read as its first clause and kept
 * whole in the transcript.
 */
export function voiceScript(facts: ReportFacts, mask: (text: string) => string = (text) => text): VoiceLine[] {
  const line = (agent: Agent, text: string): DraftLine => ({ agent, text: capital(speakable(mask(text))) });
  const headline = mask(facts.headline).replace(/\s+/gu, " ").trim();
  const spoken = capital(spokenHeadline(headline));
  const headlineLine: DraftLine = spoken === capital(speakable(headline)) ? line("Reporter", facts.headline) : { agent: "Reporter", text: spoken, full: capital(headline) };
  const signOffs = handoverLines(facts.crew).map(([agent, text]) => line(agent, text));
  const fillers = [line("Reporter", "The full report is on the night page."), line("Watchdog", "That is the handover from the night shift.")];
  const build = (kept: number): DraftLine[] => {
    const lines = [line("Reporter", `Good morning. This is the ${CREW_NAME} with your handover.`), headlineLine, ...signOffs.slice(0, kept), line("Supervisor", spokenClosing(facts))];
    return [...lines, ...fillers.slice(0, Math.max(0, MIN_LINES - lines.length))].filter(({ text }) => text !== "");
  };
  let kept = Math.min(signOffs.length, MAX_LINES - 3);
  let lines = build(kept);
  while (total(lines) > MAX_SCRIPT_CHARS && kept > 0) {
    kept -= 1;
    lines = build(kept);
  }
  const voices = new Map<Agent, (typeof VOICES)[number]>();
  return lines.map(({ agent, text, full }) => {
    const voice = voices.get(agent) ?? VOICES[voices.size % VOICES.length] ?? "kal";
    voices.set(agent, voice);
    return { agent, voice, text, ...(full === undefined ? {} : { full }) };
  });
}

/** The engine's name as the transcript's last line gives it, and the night page shows it as small print. */
const ENGINE_NAMES: Readonly<Record<VoiceEngine, string>> = { kokoro: "Kokoro", flite: "flite" };

/**
 * The transcript as it is written and shown: one `Agent: words` line each, a line cut short for speech in full. Once the
 * briefing is made, a last line names its engine ("Voices made offline by Kokoro.").
 */
export const transcriptOf = (script: readonly VoiceLine[], engine?: VoiceEngine): string =>
  `${[...script.map(({ agent, text, full }) => `${agent}: ${full ?? text}`), ...(engine === undefined ? [] : [`Voices made offline by ${ENGINE_NAMES[engine]}.`])].join("\n")}\n`;

/** What `voice/speak.py` reads: each line with its agent's fixed Kokoro voice, in order, and the pause between lines. */
export interface KokoroRequest {
  readonly lines: readonly { readonly voice: (typeof AGENT_VOICES)[Agent]; readonly speed: number; readonly text: string }[];
  readonly pause_ms: number;
}

export const kokoroRequest = (script: readonly VoiceLine[]): KokoroRequest => ({
  lines: script.map(({ agent, text }) => ({ voice: AGENT_VOICES[agent], speed: SPEED, text })),
  pause_ms: PAUSE_MS,
});

const QUIET = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"] as const;
const MONO_16K = ["-ar", SAMPLE_RATE, "-ac", "1"] as const;

/** The ffmpeg arguments for one line: the flite filter reads the line's text file with the line's voice. */
export const lineArgs = (textFile: string, voice: string, out: string): string[] => [...QUIET, "-f", "lavfi", "-i", `flite=textfile=${textFile}:voice=${voice}`, ...MONO_16K, out];

/** One call that joins the parts, in order, into one 16 kHz mono wav. */
export function concatArgs(parts: readonly string[], out: string): string[] {
  const inputs = parts.flatMap((part) => ["-i", part]);
  const labels = parts.map((_, index) => `[${index}:a]`).join("");
  return [...QUIET, ...inputs, "-filter_complex", `${labels}concat=n=${parts.length}:v=0:a=1[out]`, "-map", "[out]", ...MONO_16K, "-f", "wav", out];
}

/** A tiny call that only says whether ffmpeg has the flite filter. */
export const probeArgs = (): string[] => [...QUIET, "-f", "lavfi", "-i", "flite=text=ok:voice=kal", "-f", "null", "-"];

const FILE_BASE = /^[A-Za-z0-9._-]{1,140}$/u;

const why = (outcome: RunOutcome, what: string): string =>
  outcome.timedOut
    ? `${what} ran out of time`
    : outcome.startError !== undefined
      ? `${what} could not be started`
      : `${what} failed with exit code ${outcome.code ?? "unknown"}`;

/**
 * The flite engine: one ffmpeg call per line from its own text file, then one call that joins them into `partial`.
 * Returns undefined when `partial` was written, else why not. The files it makes are added to `made`.
 */
async function speakWithFlite(folder: string, script: readonly VoiceLine[], deps: VoiceDeps & { readonly base: string; readonly partial: string; readonly made: string[] }): Promise<string | undefined> {
  const { run, base, partial, made } = deps;
  const ffmpeg = deps.ffmpeg ?? DEFAULT_FFMPEG;
  const problemWith = deps.problemWith ?? executableProblem;
  const timeoutMs = deps.timeoutMs ?? CALL_TIMEOUT_MS;
  if (problemWith(ffmpeg) !== undefined) return "ffmpeg is missing";
  if (problemWith(NICE) !== undefined) return "nice is missing";
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: process.env["LANG"] ?? "C.UTF-8" };
  const call = (args: readonly string[]): Promise<RunOutcome> => run(NICE, ["-n", "19", ffmpeg, ...args], { cwd: folder, env, timeoutMs });
  const probe = await call(probeArgs());
  if (!probe.ok) return probe.timedOut || probe.startError !== undefined ? why(probe, "the ffmpeg check") : "ffmpeg has no flite filter";
  const parts: string[] = [];
  for (const [index, line] of script.entries()) {
    const text = `${base}-line-${index + 1}.txt`;
    const part = `${base}-part-${index + 1}.wav`;
    made.push(text, part);
    writeFileAtomic(safePath(folder, text), `${line.text}\n`);
    const outcome = await call(lineArgs(text, line.voice, part));
    if (!outcome.ok) return why(outcome, `the ffmpeg call for line ${index + 1}`);
    parts.push(part);
  }
  const joined = await call(concatArgs(parts, partial));
  return joined.ok ? undefined : why(joined, "the ffmpeg call that joins the lines");
}

/**
 * Writes `<base>-voice.txt` and `<base>.wav` in `folder`. Kokoro reads the briefing when it is set up and its model
 * files match; when it cannot or fails, flite reads it, once; when that fails too, it is skipped. The transcript's last
 * line names the engine. The line files and the partial files are removed afterwards, whatever happened. Never throws.
 */
export async function writeVoiceNote(folder: string, script: readonly VoiceLine[], deps: VoiceDeps & { readonly base: string }): Promise<VoiceResult> {
  const { run, base, kokoro } = deps;
  if (!FILE_BASE.test(base)) return { result: "skipped", reason: "the report's file name is not a plain one" };
  if (script.length === 0) return { result: "skipped", reason: "there is nothing to read" };
  const transcript = `${base}-voice.txt`;
  const wav = `${base}.wav`;
  const partial = `${base}-voice-partial.wav`;
  const made: string[] = [partial];
  const finish = (engine: VoiceEngine, kokoroWhy?: string): VoiceResult => {
    // The engines create their file with the umask's mode; the note gets the mode of every other report file.
    chmodSync(safePath(folder, partial), FILE_MODE);
    renameSync(safePath(folder, partial), safePath(folder, wav));
    writeFileAtomic(safePath(folder, transcript), transcriptOf(script, engine));
    return { result: "written", wav, transcript, engine, ...(kokoroWhy === undefined ? {} : { kokoro: kokoroWhy }) };
  };
  try {
    writeFileAtomic(safePath(folder, transcript), transcriptOf(script));
    let kokoroWhy: string | undefined;
    if (kokoro !== undefined) {
      kokoroWhy =
        kokoroProblem(kokoro, deps.problemWith ?? executableProblem) ??
        (await speakWithKokoro(kokoro, kokoroRequest(script), safePath(folder, partial), { run, timeoutMs: deps.kokoroTimeoutMs ?? KOKORO_TIMEOUT_MS }));
      if (kokoroWhy === undefined) return finish("kokoro");
    }
    const fliteWhy = await speakWithFlite(folder, script, { ...deps, partial, made });
    if (fliteWhy === undefined) return finish("flite", kokoroWhy);
    return { result: "skipped", reason: kokoroWhy === undefined ? fliteWhy : `Kokoro: ${kokoroWhy}; flite: ${fliteWhy}` };
  } catch (error) {
    return { result: "skipped", reason: `the voice note failed: ${(error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? ""}` };
  } finally {
    for (const file of made) {
      try {
        rmSync(safePath(folder, file), { force: true });
      } catch {
        // A file left over is harmless: the next note overwrites it.
      }
    }
  }
}

/** Runs a program with no shell, its output discarded, and kills it when its time is up. */
export const runProgram: ProgramRunner = (program, args, { cwd, env, timeoutMs }) =>
  new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const done = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const child = spawn(program, [...args], { cwd, env: { ...env }, shell: false, stdio: "ignore", windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("error", (error) => done({ ok: false, timedOut, startError: error.message }));
    child.once("close", (code) => done({ ok: code === 0 && !timedOut, timedOut, ...(code === null ? {} : { code }) }));
  });

export interface VoiceTarget {
  readonly runsFolder: string;
  readonly runId: string;
  readonly mask: Mask;
  readonly timeZone?: string;
  readonly links?: LinkSettings;
}

/**
 * The voice note of one run, from its log: written beside the report, then the night page is written again so it plays
 * the note. `note` gets one line with the result. Never throws, and never fails what called it.
 */
export async function makeVoiceNote(target: VoiceTarget, deps: VoiceDeps, note: (result: VoiceResult) => void): Promise<VoiceResult> {
  let outcome: VoiceResult;
  try {
    const { runsFolder, runId, mask, timeZone, links } = target;
    const events = readEvents(runsFolder, runId);
    const names = reportFiles(events, runId);
    const facts = reportFacts(events, timeZone, { runId, ...(links === undefined ? {} : { links }), ...operatorNoteOption(runsFolder, events) });
    const folder = safePath(runsFolder, dirname(names.wav));
    const base = basename(names.wav, ".wav");
    const written = await writeVoiceNote(folder, voiceScript(facts, mask), { ...deps, base });
    if (written.result === "written") {
      writeNightPage(target, events, facts);
      const { engine, kokoro } = written;
      outcome = { result: "written", wav: names.wav, transcript: names.transcript, engine, ...(kokoro === undefined ? {} : { kokoro: mask(kokoro) }) };
    } else outcome = { result: "skipped", reason: mask(written.reason) };
  } catch (error) {
    outcome = { result: "skipped", reason: `the voice note failed: ${target.mask((error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "")}` };
  }
  try {
    note(outcome);
  } catch {
    // The note is a log line only; a failure to write it changes nothing about the report.
  }
  return outcome;
}
