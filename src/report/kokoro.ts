/**
 * The morning briefing read by Kokoro, offline. `voice/speak.py` runs with the voice venv's python and `-I`, inside
 * `scripts/sandbox.sh` (no network, an empty environment, a blank home), through `nice`, with a time limit. It reads one
 * JSON file the crew writes into a fresh scratch folder and writes one WAV there. The crew checks the two model files
 * against `voice/SHA256SUMS` before it starts the script, and the script checks them again before it loads them.
 */
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { HostPaths } from "../config/host.js";
import type { ProgramRunner, RunOutcome } from "./voice.js";

export const NICE = "/usr/bin/nice";
/** Kokoro reads the whole briefing in one call, so it gets more time than a flite line. */
export const KOKORO_TIMEOUT_MS = 5 * 60_000;
/** The model files `voice/SHA256SUMS` pins, from the kokoro-onnx release `model-files-v1.1`. */
export const MODEL_FILES = ["kokoro-v1.0.int8.onnx", "voices-v1.0.bin"] as const;
/** What `speak.py` exits with, and `scripts/sandbox.sh` when it refuses a call. */
const EXIT_WORDS: Readonly<Record<number, string>> = {
  2: "speak.py refused its input",
  3: "speak.py found the model files did not match SHA256SUMS",
  4: "Kokoro could not read the briefing",
  125: "the sandbox refused the Kokoro call",
};

/** Where the Kokoro engine's parts are. Every path is absolute. */
export interface KokoroSetup {
  /** `<venvs>/voice/bin/python`. */
  readonly python: string;
  /** `<venvs>/voice`, bound read-only. */
  readonly venv: string;
  /** uv's Python builds the venv's python links into, bound read-only when they exist. */
  readonly uvPython: string;
  /** NIGHTCREW_VOICE_MODELS, or `<venvs>/voice-models`, bound read-only. */
  readonly models: string;
  /** The crew's `voice/` folder, with `speak.py` and `SHA256SUMS`, bound read-only. */
  readonly scripts: string;
  /** `scripts/sandbox.sh`. */
  readonly sandbox: string;
  readonly home: string;
  /** Each call gets a fresh folder here, removed afterwards. */
  readonly scratch: string;
}

export function kokoroSetupOf(host: Pick<HostPaths, "home" | "voice" | "uvPython">, folders: { readonly scripts: string; readonly sandbox: string; readonly scratch: string }): KokoroSetup {
  return {
    python: join(host.voice.venv, "bin", "python"),
    venv: host.voice.venv,
    uvPython: host.uvPython,
    models: host.voice.models,
    scripts: folders.scripts,
    sandbox: folders.sandbox,
    home: host.home,
    scratch: folders.scratch,
  };
}

/** `<hex>  <name>` lines, as `sha256sum` writes them, by file name. A line of another form is passed over. */
export function readSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const found = /^([0-9a-f]{64}) [ *]([A-Za-z0-9._-]+)$/u.exec(line.trim());
    if (found?.[1] !== undefined && found[2] !== undefined) sums.set(found[2], found[1]);
  }
  return sums;
}

/** The SHA-256 of a file, read in 1 MiB pieces so a large model never sits in memory whole. */
export function fileSha256(path: string): string {
  const hash = createHash("sha256");
  const piece = Buffer.alloc(1024 * 1024);
  const fd = openSync(path, "r");
  try {
    for (let read = readSync(fd, piece); read > 0; read = readSync(fd, piece)) hash.update(piece.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export type ModelCheck = { readonly state: "ok" } | { readonly state: "absent"; readonly why: string } | { readonly state: "mismatch"; readonly why: string };

/** Whether both model files are in `models` and match `sumsFile`. A file left out is "absent", not a mismatch. */
export function checkModels(models: string, sumsFile: string): ModelCheck {
  if (!existsSync(sumsFile)) return { state: "absent", why: "voice/SHA256SUMS is missing" };
  const sums = readSums(readFileSync(sumsFile, "utf8"));
  const missing = MODEL_FILES.filter((name) => !existsSync(join(models, name)) || !statSync(join(models, name)).isFile());
  if (missing.length > 0) return { state: "absent", why: `the Kokoro model files are missing (${missing.join(", ")})` };
  const wrong = MODEL_FILES.filter((name) => sums.get(name) === undefined || fileSha256(join(models, name)) !== sums.get(name));
  return wrong.length === 0 ? { state: "ok" } : { state: "mismatch", why: `the Kokoro model files do not match voice/SHA256SUMS (${wrong.join(", ")})` };
}

/**
 * The preflight's one warning line about the voice, or undefined. The voice is optional: a missing venv or missing
 * model files are no warning, only model files that are there and do not match.
 */
export function voiceModelWarning(setup: Pick<KokoroSetup, "python" | "models" | "scripts">): string | undefined {
  if (!existsSync(setup.python)) return undefined;
  const check = checkModels(setup.models, join(setup.scripts, "SHA256SUMS"));
  return check.state === "mismatch" ? `${check.why}; the night uses flite for the morning briefing` : undefined;
}

/** Why the Kokoro engine cannot be used, or undefined when it can. Its model files are checked here. */
export function kokoroProblem(setup: KokoroSetup, problemWith: (path: string) => string | undefined): string | undefined {
  if (problemWith(setup.python) !== undefined) return "the voice venv is missing";
  if (!existsSync(join(setup.scripts, "speak.py"))) return "voice/speak.py is missing";
  if (problemWith(setup.sandbox) !== undefined) return "sandbox.sh is missing";
  if (problemWith(NICE) !== undefined) return "nice is missing";
  const check = checkModels(setup.models, join(setup.scripts, "SHA256SUMS"));
  return check.state === "ok" ? undefined : check.why;
}

const failure = (outcome: RunOutcome): string =>
  outcome.timedOut
    ? "the Kokoro call ran out of time"
    : outcome.startError !== undefined
      ? "the Kokoro call could not be started"
      : (EXIT_WORDS[outcome.code ?? -1] ?? `the Kokoro call failed with exit code ${outcome.code ?? "unknown"}`);

/** What `speak.py` reads and writes in the work folder. It takes bare file names only. */
export const BRIEFING_JSON = "briefing.json";
export const BRIEFING_WAV = "briefing.wav";

/** The arguments of `nice`: the sandbox, its read-only paths, then the voice venv's python running `speak.py`. */
export function kokoroArgs(setup: KokoroSetup, work: string, tmp: string): string[] {
  const ro = [setup.venv, ...(existsSync(setup.uvPython) ? [setup.uvPython] : []), setup.models, setup.scripts];
  return [
    ...["-n", "19", setup.sandbox, "--work", work, "--tmp", tmp],
    ...ro.flatMap((path) => ["--ro", path]),
    ...["--env", "PYTHONDONTWRITEBYTECODE=1", "--"],
    // Bare names: sandbox.sh starts the command in the --work folder (bwrap --chdir), and speak.py joins them to it.
    ...[setup.python, "-I", join(setup.scripts, "speak.py"), BRIEFING_JSON, BRIEFING_WAV, setup.models],
  ];
}

/**
 * Writes the request into a fresh scratch folder, runs `speak.py` in the sandbox and copies its WAV to `out`. Returns
 * undefined when the WAV was written, else why not. The scratch folder is removed whatever happened. Never throws.
 */
export async function speakWithKokoro(setup: KokoroSetup, request: unknown, out: string, deps: { readonly run: ProgramRunner; readonly timeoutMs?: number }): Promise<string | undefined> {
  let folder: string | undefined;
  try {
    mkdirSync(setup.scratch, { recursive: true, mode: 0o700 });
    folder = mkdtempSync(join(setup.scratch, "voice-"));
    const work = join(folder, "work");
    const tmp = join(folder, "tmp");
    for (const path of [work, tmp]) mkdirSync(path, { mode: 0o700 });
    writeRequest(join(work, BRIEFING_JSON), request);
    const outcome = await deps.run(NICE, kokoroArgs(setup, work, tmp), {
      cwd: work,
      env: { HOME: setup.home, LANG: "C.UTF-8" },
      timeoutMs: deps.timeoutMs ?? KOKORO_TIMEOUT_MS,
    });
    if (!outcome.ok) return failure(outcome);
    const wav = join(work, BRIEFING_WAV);
    if (!existsSync(wav) || readFileSync(wav).subarray(0, 4).toString("latin1") !== "RIFF") return "speak.py wrote no WAV";
    copyFileSync(wav, out);
    return undefined;
  } catch (error) {
    return `the Kokoro call failed: ${(error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? ""}`;
  } finally {
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
}

/** The request goes into a new file of the fresh folder, readable by the crew only. */
const writeRequest = (path: string, request: unknown): void => writeFileSync(path, `${JSON.stringify(request)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
