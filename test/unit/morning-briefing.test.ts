import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { KOKORO_TIMEOUT_MS, voiceModelWarning, type KokoroSetup } from "../../src/report/kokoro.js";
import { reportFacts, reportFiles } from "../../src/report/morning-report.js";
import {
  AGENT_VOICES,
  CALM_SIGN_OFF,
  handoverLines,
  kokoroRequest,
  NICE,
  speakable,
  voiceScript,
  writeVoiceNote,
  type ProgramRunner,
  type RunOptions,
  type RunOutcome,
} from "../../src/report/voice.js";
import { tempFolder } from "../support/files.js";
import { TestNight } from "../support/night.js";
import { cleanNight, roughNight } from "../support/night-logs.js";
import { voiceFiles } from "../support/voice-models.js";

const SANDBOX = "/opt/test/crew/scripts/sandbox.sh";
const FFMPEG = "/opt/test/ffmpeg";
const VENV = "/opt/test/venvs/voice";
const SPEAK_PY = fileURLToPath(new URL("../../../voice/speak.py", import.meta.url));
const PYTHON = "/usr/bin/python3";
const OK: RunOutcome = { ok: true, timedOut: false, code: 0 };
const always = (): undefined => undefined;

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

/**
 * Runs neither Kokoro nor ffmpeg. A Kokoro call (the sandbox through nice) keeps the request it was given and writes
 * the WAV it would write; an ffmpeg call writes its output file. Each engine answers with its own outcome.
 */
function fakeEngines(answers: { readonly kokoro?: RunOutcome; readonly flite?: RunOutcome } = {}): { run: ProgramRunner; calls: Call[]; requests: unknown[] } {
  const calls: Call[] = [];
  const requests: unknown[] = [];
  const run: ProgramRunner = async (program, args, options) => {
    calls.push({ program, args, options });
    if (args[2] === SANDBOX) {
      const outcome = answers.kokoro ?? OK;
      // speak.py takes bare names and joins them to the folder it starts in, which is the work folder.
      requests.push(JSON.parse(readFileSync(join(options.cwd, args.at(-3) ?? ""), "utf8")));
      if (outcome.ok) writeFileSync(join(options.cwd, args.at(-2) ?? ""), "RIFF....WAVE");
      return outcome;
    }
    const outcome = answers.flite ?? OK;
    const out = args.at(-1) ?? "-";
    if (outcome.ok && out !== "-") writeFileSync(join(options.cwd, out), "RIFF");
    return outcome;
  };
  return { run, calls, requests };
}

const kokoroCalls = (calls: readonly Call[]): Call[] => calls.filter(({ args }) => args[2] === SANDBOX);
const fliteCalls = (calls: readonly Call[]): Call[] => calls.filter(({ args }) => args[2] === FFMPEG);

/** The Kokoro engine's parts in a temp folder, with stand-in model files that match, differ or are left out. */
function kokoroSetup(t: TestContext, models: "match" | "mismatch" | "none" = "match"): KokoroSetup {
  const root = tempFolder(t, "briefing");
  const files = voiceFiles(root, models);
  return { python: join(VENV, "bin", "python"), venv: VENV, uvPython: join(root, "no-uv"), models: files.models, scripts: files.scripts, sandbox: SANDBOX, home: join(root, "home"), scratch: join(root, "scratch") };
}

test("the crew writes one request for a known night: each agent's fixed voice, in order, with the handover's words", () => {
  const request = kokoroRequest(voiceScript(reportFacts(cleanNight(), "UTC")));
  const line = (voice: string, text: string): { voice: string; speed: number; text: string } => ({ voice, speed: 1, text });
  assert.deepEqual(request, {
    lines: [
      line("af_heart", "Good morning. This is the Ewoibuilds Night Crew with your handover."),
      line("af_heart", "Quiet night, nobody woken: while you slept the crew fixed 3 SonarQube issues and merged 3 pull requests, no job was parked and nothing needs you urgently."),
      line("am_michael", "Scout here. I read 30 open issues."),
      line("bm_george", "Tirion. 3 attempts, 3 passed every check."),
      line("bf_emma", "Reviewer. I looked at 3 candidates and turned none down."),
      line("am_puck", "Breaker. I ran the base's tests against the change for 3 candidates."),
      line("am_adam", "Verifier. I read the SonarQube gate on 1 exact commit."),
      line("af_bella", CALM_SIGN_OFF),
    ],
    pause_ms: 350,
  });
  const rough = kokoroRequest(voiceScript(reportFacts(roughNight(), "UTC"))).lines;
  assert.equal(rough.find(({ voice }) => voice === "bf_emma")?.text, "Reviewer. I looked at 3 candidates and turned 2 down. I stand by both.");
  assert.equal(rough.at(-1)?.text, "2 things to check, first: Pull request 21 waits for you.", "the sign-off counts what to check");
  assert.ok(!rough.some(({ text }) => /coffee|nothing needs you/iu.test(text)));
});

test("each role hands over in the first person, in short sentences, with figures, inside the speakable filter", () => {
  const lines = handoverLines({
    scout: { open: 164, picked: 7 },
    fixer: { attempts: 6, passed: 5 },
    reviewer: { reviewed: 6, refused: 1 },
    breaker: { ran: 0, steps: 2 },
    verifier: { commits: 1 },
    supervisor: { merged: 5, held: 1 },
    watchdog: { down: 2 },
  });
  assert.deepEqual(lines, [
    ["Scout", "Scout here. I read 164 open issues and picked 7 worth doing."],
    ["Tirion", "Tirion. 6 attempts, 5 passed every check."],
    ["Reviewer", "Reviewer. I looked at 6 candidates and turned 1 down. I stand by that."],
    ["Breaker", "Breaker. No behaviour check ran for 2 candidates, so I claim none."],
    ["Verifier", "Verifier. I read the SonarQube gate on 1 exact commit."],
    ["Supervisor", "Supervisor. I merged 5 pull requests and held 1 for you."],
    ["Watchdog", "Watchdog. I found the crew down 2 times and wrote it in the log."],
  ]);
  const quiet = handoverLines({ scout: { picked: 0 }, fixer: { attempts: 1, passed: 0 }, reviewer: { reviewed: 4, refused: 3 }, watchdog: { down: 0 } });
  assert.deepEqual(quiet, [
    ["Scout", "Scout here. I read the open issues, but their count was not recorded. I picked none worth doing."],
    ["Tirion", "Tirion. 1 attempt, none passed every check."],
    ["Reviewer", "Reviewer. I looked at 4 candidates and turned 3 down. I stand by all 3."],
    ["Watchdog", "Watchdog. Nothing to report, which is the point."],
  ]);
  assert.deepEqual(handoverLines({}), [], "a role with nothing in the log says nothing");
  assert.deepEqual(handoverLines({ breaker: { ran: 3, steps: 3, broken: 1 } }), [
    ["Breaker", "Breaker. I ran the base's tests against the change for 3 candidates. 1 broke a test that passed before, so it failed."],
  ]);
  for (const [, text] of [...lines, ...quiet]) assert.equal(speakable(text), text, "the filter leaves every handover as it is");
});

test("every agent has its own fixed voice, and speak.py allows exactly those voices", () => {
  assert.deepEqual(AGENT_VOICES, {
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
  });
  assert.equal(new Set(Object.values(AGENT_VOICES)).size, Object.keys(AGENT_VOICES).length, "no two agents share a voice");
  const block = /VOICES = frozenset\(\s*\{([^}]*)\}/u.exec(readFileSync(SPEAK_PY, "utf8"))?.[1] ?? "";
  const allowed = [...block.matchAll(/"([a-z_]+)"/gu)].map((found) => found[1]);
  assert.deepEqual(allowed.sort(), Object.values(AGENT_VOICES).sort());
});

test("speak.py refuses a voice off its list, too many or too long lines and a bad request with 2, and a model that does not match with 3", (t) => {
  if (!existsSync(PYTHON)) {
    t.skip(`${PYTHON} is not on this host`);
    return;
  }
  const root = tempFolder(t, "speak-py");
  const { models } = voiceFiles(root, "mismatch");
  const speak = (request: unknown, folder = models): { code: number | null; stderr: string } => {
    const file = join(root, "briefing.json");
    writeFileSync(file, typeof request === "string" ? request : JSON.stringify(request));
    const ran = spawnSync(PYTHON, ["-I", "-B", SPEAK_PY, "briefing.json", "briefing.wav", folder], { cwd: root, env: {}, encoding: "utf8", timeout: 30_000 });
    return { code: ran.status, stderr: ran.stderr };
  };
  const line = (text = "Good morning.", voice = "af_heart", speed: unknown = 1): Record<string, unknown> => ({ voice, speed, text });
  const refused: [string, unknown, RegExp][] = [
    ["a voice off the list", { lines: [line("Hi.", "en_whisper")], pause_ms: 350 }, /voice that is not allowed/u],
    ["41 lines", { lines: Array.from({ length: 41 }, () => line()), pause_ms: 350 }, /41 lines; at most 40/u],
    ["a line of 601 characters", { lines: [line("a".repeat(601))], pause_ms: 350 }, /601 characters; at most 600/u],
    ["no lines", { lines: [], pause_ms: 350 }, /at least 1 line/u],
    ["an extra key", { lines: [line()], pause_ms: 350, model: "/etc/passwd" }, /"lines" and "pause_ms" only/u],
    ["a line with an extra key", { lines: [{ ...line(), lang: "x" }], pause_ms: 350 }, /"voice", "speed" and "text" only/u],
    ["a speed as text", { lines: [line("Hi.", "af_heart", "1")], pause_ms: 350 }, /speed outside/u],
    ["a pause that is too long", { lines: [line()], pause_ms: 60_000 }, /"pause_ms" must be/u],
    ["no JSON", "not json", /cannot be read/u],
  ];
  for (const [name, request, why] of refused) {
    const { code, stderr } = speak(request);
    assert.equal(code, 2, `${name}: ${stderr}`);
    assert.match(stderr, why, name);
  }
  assert.equal(speak({ lines: Array.from({ length: 40 }, () => line("a".repeat(600))), pause_ms: 350 }).code, 3, "40 lines of 600 characters pass the input check");
  const mismatch = speak({ lines: [line()], pause_ms: 350 });
  assert.deepEqual([mismatch.code, /does not match SHA256SUMS; it is not loaded/u.test(mismatch.stderr)], [3, true], mismatch.stderr);
  const missing = speak({ lines: [line()], pause_ms: 350 }, join(root, "nowhere"));
  assert.deepEqual([missing.code, /is missing/u.test(missing.stderr)], [3, true], missing.stderr);
  assert.equal(existsSync(join(root, "briefing.wav")), false, "nothing is written");
});

test("speak.py takes bare file names in its work folder: a slash, '..', an absolute path or a wrong extension is refused with 2", (t) => {
  if (!existsSync(PYTHON)) {
    t.skip(`${PYTHON} is not on this host`);
    return;
  }
  const root = tempFolder(t, "speak-py-names");
  const work = join(root, "work");
  mkdirSync(join(work, "sub"), { recursive: true });
  const { models } = voiceFiles(root, "mismatch");
  const request = JSON.stringify({ lines: [{ voice: "af_heart", speed: 1, text: "Good morning." }], pause_ms: 350 });
  for (const file of [join(root, "outside.json"), join(work, "briefing.json"), join(work, "sub", "briefing.json"), join(work, ".briefing.json")]) writeFileSync(file, request);
  symlinkSync(join(root, "outside.json"), join(work, "linked.json"));
  const speak = (briefing: string, out = "briefing.wav"): { code: number | null; stderr: string } => {
    const ran = spawnSync(PYTHON, ["-I", "-B", SPEAK_PY, briefing, out, models], { cwd: work, env: {}, encoding: "utf8", timeout: 30_000 });
    return { code: ran.status, stderr: ran.stderr };
  };
  const refused: [string, string, string, RegExp][] = [
    ["a name with a slash", "sub/briefing.json", "briefing.wav", /must be a bare file name/u],
    ["an output with a slash", "briefing.json", "sub/briefing.wav", /must be a bare file name/u],
    ["a name with '..'", "../outside.json", "briefing.wav", /must be a bare file name/u],
    ["an output with '..'", "briefing.json", "../briefing.wav", /must be a bare file name/u],
    ["an absolute path", join(root, "outside.json"), "briefing.wav", /must be a bare file name/u],
    ["an absolute output", "briefing.json", join(root, "briefing.wav"), /must be a bare file name/u],
    ["a name starting with a dot", ".briefing.json", "briefing.wav", /must be a bare file name/u],
    ["a briefing that is not .json", "briefing.txt", "briefing.wav", /must be a file name ending in \.json/u],
    ["an output that is not .wav", "briefing.json", "briefing.mp3", /must be a file name ending in \.wav/u],
    ["an extension alone", "briefing.json", ".wav", /must be a file name ending in \.wav/u],
    ["a link out of the work folder", "linked.json", "briefing.wav", /leads outside the work folder/u],
  ];
  for (const [name, briefing, out, why] of refused) {
    const { code, stderr } = speak(briefing, out);
    assert.equal(code, 2, `${name}: ${stderr}`);
    assert.match(stderr, why, name);
  }
  const bare = speak("briefing.json");
  assert.deepEqual([bare.code, /does not match SHA256SUMS/u.test(bare.stderr)], [3, true], `bare names pass the input check: ${bare.stderr}`);
  const notFolder = spawnSync(PYTHON, ["-I", "-B", SPEAK_PY, "briefing.json", "briefing.wav", join(work, "briefing.json")], { cwd: work, env: {}, encoding: "utf8", timeout: 30_000 });
  assert.deepEqual([notFolder.status, /the models folder is missing/u.test(notFolder.stderr)], [3, true], `a models path that is no folder: ${notFolder.stderr}`);
  for (const folder of [root, work, join(work, "sub")]) assert.equal(existsSync(join(folder, "briefing.wav")), false, `nothing is written in ${folder}`);
});

test("Kokoro reads the briefing when it is ready: one sandboxed call through nice, the venv's python with -I, 5 minutes, a bare environment", async (t) => {
  const kokoro = kokoroSetup(t);
  const folder = tempFolder(t, "briefing-out");
  const script = voiceScript(reportFacts(cleanNight(), "UTC"));
  const { run, calls, requests } = fakeEngines();
  const result = await writeVoiceNote(folder, script, { run, ffmpeg: FFMPEG, problemWith: always, kokoro, base: "morning-report-run-clean" });
  assert.deepEqual(result, { result: "written", wav: "morning-report-run-clean.wav", transcript: "morning-report-run-clean-voice.txt", engine: "kokoro" });
  assert.equal(calls.length, 1, "flite is not called");
  const [call] = calls;
  assert.equal(call?.program, NICE);
  const args = call?.args ?? [];
  assert.deepEqual(args.slice(0, 3), ["-n", "19", SANDBOX]);
  const ro = args.flatMap((arg, index) => (args[index - 1] === "--ro" ? [arg] : []));
  assert.deepEqual(ro, [VENV, kokoro.models, kokoro.scripts], "the venv, the models and voice/ only, read-only; uv's builds only when they exist");
  const command = args.slice(args.indexOf("--") + 1);
  assert.deepEqual(command, [kokoro.python, "-I", join(kokoro.scripts, "speak.py"), "briefing.json", "briefing.wav", kokoro.models], "the briefing and the WAV go by bare names");
  assert.equal(call?.options.cwd, args[args.indexOf("--work") + 1], "the call starts in the work folder the sandbox gets");
  assert.deepEqual(Object.keys(call?.options.env ?? {}).sort(), ["HOME", "LANG"]);
  assert.equal(call?.options.timeoutMs, KOKORO_TIMEOUT_MS);
  assert.equal(KOKORO_TIMEOUT_MS, 300_000);
  assert.deepEqual(requests, [kokoroRequest(script)], "speak.py gets the request the crew built");
  assert.deepEqual(readdirSync(folder).sort(), ["morning-report-run-clean-voice.txt", "morning-report-run-clean.wav"]);
  assert.deepEqual(readdirSync(kokoro.scratch), [], "the scratch folder is removed");
  assert.equal(readFileSync(join(folder, "morning-report-run-clean-voice.txt"), "utf8").split("\n").at(-2), "Voices made offline by Kokoro.");
});

test("when Kokoro cannot read the briefing, flite reads it once, and when flite fails too it is skipped with both reasons", async (t) => {
  const script = voiceScript(reportFacts(cleanNight(), "UTC"));
  const cases: [string, "match" | "mismatch" | "none", Parameters<typeof fakeEngines>[0], (path: string) => string | undefined, Record<string, unknown>, number][] = [
    ["synthesis fails", "match", { kokoro: { ok: false, timedOut: false, code: 4 } }, always, { engine: "flite", kokoro: "Kokoro could not read the briefing" }, 1],
    ["a timeout", "match", { kokoro: { ok: false, timedOut: true } }, always, { engine: "flite", kokoro: "the Kokoro call ran out of time" }, 1],
    ["speak.py refuses the models", "match", { kokoro: { ok: false, timedOut: false, code: 3 } }, always, { engine: "flite", kokoro: "speak.py found the model files did not match SHA256SUMS" }, 1],
    ["the sandbox refuses", "match", { kokoro: { ok: false, timedOut: false, code: 125 } }, always, { engine: "flite", kokoro: "the sandbox refused the Kokoro call" }, 1],
    ["no voice venv", "match", {}, (path) => (path.startsWith(VENV) ? "names no file" : undefined), { engine: "flite", kokoro: "the voice venv is missing" }, 0],
    ["no model files", "none", {}, always, { engine: "flite", kokoro: "the Kokoro model files are missing (kokoro-v1.0.int8.onnx, voices-v1.0.bin)" }, 0],
    [
      "model files that do not match",
      "mismatch",
      {},
      always,
      { engine: "flite", kokoro: "the Kokoro model files do not match voice/SHA256SUMS (kokoro-v1.0.int8.onnx, voices-v1.0.bin)" },
      0,
    ],
    [
      "both fail",
      "match",
      { kokoro: { ok: false, timedOut: false, code: 4 }, flite: { ok: false, timedOut: false, code: 1 } },
      always,
      { result: "skipped", reason: "Kokoro: Kokoro could not read the briefing; flite: ffmpeg has no flite filter" },
      1,
    ],
  ];
  for (const [name, models, answers, problemWith, expected, kokoroRuns] of cases) {
    const folder = tempFolder(t, `briefing-${name.replaceAll(" ", "-")}`);
    const { run, calls } = fakeEngines(answers);
    const result = await writeVoiceNote(folder, script, { run, ffmpeg: FFMPEG, problemWith, kokoro: kokoroSetup(t, models), base: "morning-report-x" });
    const written = { result: "written", wav: "morning-report-x.wav", transcript: "morning-report-x-voice.txt" };
    assert.deepEqual(result, expected["result"] === "skipped" ? expected : { ...written, ...expected }, name);
    assert.equal(kokoroCalls(calls).length, kokoroRuns, `${name}: Kokoro calls`);
    assert.ok(fliteCalls(calls).length >= 1, `${name}: flite is tried`);
    assert.ok(calls.findIndex(({ args }) => args[2] === FFMPEG) >= kokoroRuns, `${name}: flite only after Kokoro`);
    const files = readdirSync(folder).sort();
    assert.deepEqual(files, expected["result"] === "skipped" ? ["morning-report-x-voice.txt"] : ["morning-report-x-voice.txt", "morning-report-x.wav"], name);
  }
});

test("the report.voice line names the engine, or why flite stood in, and a failed briefing changes nothing about the stop", async (t) => {
  const check = async (models: "match" | "mismatch", answers: Parameters<typeof fakeEngines>[0]): Promise<{ data: Record<string, unknown> | undefined; result: string; night: TestNight; reason: string }> => {
    const night = TestNight.with(t, { 1: {} });
    const { run } = fakeEngines(answers);
    const reason = await night.run({ voice: { run, ffmpeg: FFMPEG, problemWith: always, kokoro: kokoroSetup(t, models) } });
    const [line, ...more] = night.events("report.voice");
    assert.equal(more.length, 0, "one report.voice line");
    return { data: line?.data ?? undefined, result: line?.result ?? "", night, reason };
  };
  const kokoro = await check("match", {});
  assert.equal(kokoro.reason, "window_closed");
  assert.equal(kokoro.result, "written");
  assert.deepEqual({ ...kokoro.data, file: undefined }, { file: undefined, engine: "kokoro" });
  const events = kokoro.night.events();
  const files = reportFiles(events, events[0]?.run_id ?? "");
  const page = readFileSync(join(kokoro.night.folders.runs, files.html), "utf8");
  assert.ok(page.includes("<small>voices made offline by Kokoro</small>"), "the night page names Kokoro in the transcript's small print");
  assert.equal(page.match(/Kokoro/gu)?.length, 1, "and nowhere else");

  const mismatch = await check("mismatch", {});
  assert.equal(mismatch.result, "written");
  assert.equal(mismatch.data?.["engine"], "flite");
  assert.match(String(mismatch.data?.["kokoro"]), /do not match voice\/SHA256SUMS/u);

  const failed = await check("match", { kokoro: { ok: false, timedOut: true }, flite: { ok: false, timedOut: true } });
  assert.equal(failed.reason, "window_closed", "the stop is the same");
  assert.equal(failed.result, "skipped");
  assert.equal(failed.data?.["reason"], "Kokoro: the Kokoro call ran out of time; flite: the ffmpeg check ran out of time");
  const failedEvents = failed.night.events();
  const failedFiles = reportFiles(failedEvents, failedEvents[0]?.run_id ?? "");
  for (const file of [failedFiles.markdown, failedFiles.html]) assert.ok(existsSync(join(failed.night.folders.runs, file)), file);
});

test("the preflight's voice check: a missing venv or missing models are fine, models that do not match give one warning", (t) => {
  const root = tempFolder(t, "voice-preflight");
  const python = join(root, "venvs", "voice", "bin", "python");
  const warning = (models: "match" | "mismatch" | "none", venv: boolean): string | undefined => {
    const files = voiceFiles(join(root, `${models}-${String(venv)}`), models);
    return voiceModelWarning({ python: venv ? python : join(root, "no-venv", "python"), ...files });
  };
  assert.equal(warning("mismatch", false), undefined, "no voice venv: the voice is optional");
  mkdirSync(join(root, "venvs", "voice", "bin"), { recursive: true });
  writeFileSync(python, "");
  assert.equal(warning("none", true), undefined, "no model files: the voice is optional");
  assert.equal(warning("match", true), undefined);
  assert.equal(warning("mismatch", true), "the Kokoro model files do not match voice/SHA256SUMS (kokoro-v1.0.int8.onnx, voices-v1.0.bin); the night uses flite for the morning briefing");
});
