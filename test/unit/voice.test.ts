import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reportContent } from "../../src/notify/messages.js";
import { reportFacts, reportFiles, writeMorningReport, type ReportFacts } from "../../src/report/morning-report.js";
import {
  CALL_TIMEOUT_MS,
  makeVoiceNote,
  MAX_HEADLINE_CHARS,
  MAX_SCRIPT_CHARS,
  NICE,
  speakable,
  spokenHeadline,
  transcriptOf,
  voiceScript,
  writeVoiceNote,
  type ProgramRunner,
  type RunOptions,
  type RunOutcome,
  type VoiceResult,
} from "../../src/report/voice.js";
import { readEvents } from "../../src/runlog/log-files.js";
import { createMask } from "../../src/runlog/mask.js";
import { TestNight } from "../support/night.js";
import { cleanNight, roughNight, signInNight } from "../support/night-logs.js";
import { runsFolderWith } from "../support/run-folder.js";
import { tempFolder } from "../support/files.js";

const FFMPEG = "/opt/test/ffmpeg";
const SPOKEN = /^[A-Za-z0-9 .,:'-]*$/u;

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

/** A runner that never runs ffmpeg: it records each call and writes the file a call would write. */
function fakeRunner(answer: (call: Call, index: number) => RunOutcome = () => ({ ok: true, timedOut: false, code: 0 })): { run: ProgramRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: ProgramRunner = async (program, args, options) => {
    const call = { program, args, options };
    calls.push(call);
    const outcome = answer(call, calls.length - 1);
    const out = args.at(-1) ?? "-";
    if (outcome.ok && out !== "-") writeFileSync(join(options.cwd, out), "RIFF");
    return outcome;
  };
  return { run, calls };
}

const always = (): undefined => undefined;

test("each voice line keeps only letters, digits, spaces and . , : ' -, with rule ids and file paths read out", () => {
  assert.equal(speakable("Fixed python:S1481 in arrow/core.py."), "Fixed an unused local variable in core dot py.");
  assert.equal(speakable("python:S9999 in library/sub.dir/my_file.test.py"), "rule S9999 in my file dot test dot py");
  assert.equal(speakable(`<script>alert("x")</script> $5 & 50% {x} [y] #z \u2014 done`), "script alert x script 5 50 x y z done");
  assert.equal(speakable("python:S7492: a list built inside any() or all()"), "a list built inside any or all: a list built inside any or all");
  assert.equal(speakable("It's 03:12, step 4 of 6 - ok."), "It's 03:12, step 4 of 6 - ok.");
  const facts = reportFacts(roughNight(), "UTC");
  const crafted: ReportFacts = { ...facts, headline: `python:S125 in arrow/parser.py <img src=x> \`rm -rf\` ✓ ${facts.headline}` };
  const script = voiceScript(crafted);
  for (const { text } of script) assert.match(text, SPOKEN, text);
  assert.ok(script[1]?.text.startsWith("Commented-out code in parser dot py img src x rm -rf Critical first"), script[1]?.text);
  assert.ok((script[1]?.text.length ?? 0) <= 240);
});

test("a long run of dots and slashes is read fast, as the file at its end or as nothing", () => {
  const started = performance.now();
  assert.equal(speakable(`Fixed ${"./".repeat(20_000)}arrow/core.py.`), "Fixed core dot py.");
  assert.equal(speakable(`Nothing here ${"./".repeat(20_000)}..//..`), "Nothing here.");
  assert.equal(speakable(`${"/".repeat(40_000)}x.py`), "x dot py");
  assert.ok(performance.now() - started < 1000, "read in under a second");
});

test("the script has 5 to 8 lines and at most 900 characters, however busy the night was", () => {
  const facts = reportFacts(cleanNight(), "UTC");
  const counts = (script: ReturnType<typeof voiceScript>): [number, number] => [script.length, script.map(({ text }) => text).join("\n").length];
  const [lines, chars] = counts(voiceScript(facts));
  assert.ok(lines >= 5 && lines <= 8 && chars <= MAX_SCRIPT_CHARS, `${lines} lines, ${chars} characters`);
  const big = 123_456_789;
  const crew = {
    scout: { open: big, picked: big },
    fixer: { attempts: big, passed: big },
    reviewer: { reviewed: big, refused: big },
    breaker: { ran: 0, steps: big },
    verifier: { commits: big },
    supervisor: { merged: big, held: big },
    watchdog: { down: big },
  };
  const busy: ReportFacts = { ...facts, headline: `Rough night: ${"the crew worked through a long list, ".repeat(8)}and 1 thing needs you.`, crew };
  const [busyLines, busyChars] = counts(voiceScript(busy));
  assert.ok(busyLines >= 5 && busyLines <= 8, `${busyLines} lines`);
  assert.ok(busyChars <= MAX_SCRIPT_CHARS, `${busyChars} characters`);
  const none: ReportFacts = { ...facts, crew: {} };
  assert.equal(voiceScript(none).length, 5, "short nights are filled to five lines");
});

/** The exit-code streak night, ended in time, with a critical line when `critical` is set. SonarQube agrees with its 3 merges. */
function streakNight(critical = false): ReportFacts {
  const night = signInNight();
  night.add(1, "scout", "sonar.count", "30 open", { when: "before", open: 30, round: 1 });
  night.add(230, "scout", "sonar.count", "27 open", { when: "after", open: 27 });
  if (critical) night.add(100, "supervisor", "crew.incident", "unexpected error", { note: "boom" }, null, true);
  night.add(240, "supervisor", "crew.stop", "window_closed");
  return reportFacts(night.lines, "UTC");
}

test("the closing line says what the flags and the headline say: nothing, one serious flag, or a critical item first", () => {
  const closing = (facts: ReportFacts): string => voiceScript(facts).findLast(({ agent }) => agent === "Supervisor")?.text ?? "";
  assert.equal(closing(reportFacts(cleanNight(), "UTC")), "Nothing needs you this morning. Go get a coffee.");
  const serious = streakNight();
  assert.match(serious.headline, /one thing to check: candidates failed in a row with the same exit code\.$/u);
  assert.equal(closing(serious), "One thing to check: candidates failed in a row with the same exit code.");
  const critical = streakNight(true);
  assert.equal(closing(critical), "2 things to check, first: The crew hit an unexpected error at 00:10 UTC.");
  for (const script of [voiceScript(serious), voiceScript(critical)]) assert.ok(!script.some(({ text }) => /go get (?:a )?coffee|nothing needs you/iu.test(text)));
});

test("a headline over 160 characters is read as its first clause, and the transcript keeps it whole", () => {
  const short = "Quiet night, nobody woken: while you slept the crew fixed 1 SonarQube issue and merged 1 pull request, no job was parked.";
  assert.equal(spokenHeadline(short), speakable(short), "a short headline is read whole");
  const facts = streakNight();
  assert.ok(facts.headline.length > MAX_HEADLINE_CHARS && !facts.headline.includes(";"), facts.headline);
  assert.equal(spokenHeadline(facts.headline), "Rough night: the crew fixed 3 SonarQube issues and merged 3 pull requests.");
  const long = `Critical first: ${"a very long account of the night ".repeat(3)}at 00:30 UTC; the crew also fixed 1 SonarQube issue and merged 1 pull request, no job was parked, and 1 thing needs you.`;
  assert.equal(spokenHeadline(long), `Critical first: ${"a very long account of the night ".repeat(3)}at 00:30 UTC.`);
  const script = voiceScript(facts);
  assert.equal(script[1]?.text, "Rough night: the crew fixed 3 SonarQube issues and merged 3 pull requests.");
  assert.equal(script[1]?.full, facts.headline);
  assert.ok(transcriptOf(script).split("\n").includes(`Reporter: ${facts.headline}`), "the transcript has the full headline");
  assert.equal(voiceScript(reportFacts(cleanNight(), "UTC"))[1]?.full, undefined, "a headline read whole is not repeated");
});

test("a semicolon is read as a comma, so a clause break is never lost", () => {
  const headline = "Quiet night, nobody woken: while you slept the crew merged 5 fixes; SonarQube shows 4 fewer open issues; 0 jobs were parked and nothing needs you urgently.";
  const spoken = "Quiet night, nobody woken: while you slept the crew merged 5 fixes, SonarQube shows 4 fewer open issues, 0 jobs were parked and nothing needs you urgently.";
  assert.equal(speakable(headline), spoken);
  assert.equal(speakable("one ; two;;three;"), "one, two, three,");
  const facts: ReportFacts = { ...reportFacts(cleanNight(), "UTC"), headline };
  assert.equal(voiceScript(facts)[1]?.text, spoken);
  const long = `Quiet night, nobody woken: while you slept the crew ${"worked hard ".repeat(6)}and merged 5 fixes, and SonarQube shows 4 fewer open issues, no job was parked and nothing needs you urgently.`;
  assert.equal(spokenHeadline(long), `Quiet night, nobody woken: while you slept the crew ${"worked hard ".repeat(6)}and merged 5 fixes.`, "a long headline with no semicolon is cut after its opening words");
});

test("each agent keeps one voice, kal, slt, rms and awb in turn", () => {
  const script = voiceScript(reportFacts(roughNight(), "UTC"));
  const byAgent = new Map(script.map(({ agent, voice }) => [agent, voice]));
  for (const { agent, voice } of script) assert.equal(byAgent.get(agent), voice, agent);
  const order = [...new Set(script.map(({ agent }) => agent))].map((agent) => byAgent.get(agent));
  assert.deepEqual(order.slice(0, 4), ["kal", "slt", "rms", "awb"]);
  if (order.length > 4) assert.equal(order[4], "kal");
  assert.ok(script.some(({ agent }) => agent === "Tirion"), "the Fixer speaks as Tirion");
});

test("ffmpeg is called with an argument array through nice, the flite filter, a voice per line, a time limit and a bare environment", async (t) => {
  const folder = tempFolder(t, "voice");
  const script = voiceScript(reportFacts(cleanNight(), "UTC"));
  const { run, calls } = fakeRunner();
  const result = await writeVoiceNote(folder, script, { run, ffmpeg: FFMPEG, problemWith: always, base: "morning-report-run-clean" });
  assert.deepEqual(result, { result: "written", wav: "morning-report-run-clean.wav", transcript: "morning-report-run-clean-voice.txt", engine: "flite" });
  assert.equal(calls.length, script.length + 2, "a check, one call per line, one join");
  for (const { program, args, options } of calls) {
    assert.equal(program, NICE);
    assert.ok(Array.isArray(args));
    assert.deepEqual(args.slice(0, 3), ["-n", "19", FFMPEG]);
    assert.equal(options.timeoutMs, CALL_TIMEOUT_MS);
    assert.equal(options.cwd, folder);
    assert.deepEqual(Object.keys(options.env).sort(), ["LANG", "PATH"]);
  }
  script.forEach(({ voice }, index) => {
    const args = calls[index + 1]?.args ?? [];
    assert.ok(args.includes(`flite=textfile=morning-report-run-clean-line-${index + 1}.txt:voice=${voice}`), args.join(" "));
    assert.deepEqual(args.slice(-5), ["-ar", "16000", "-ac", "1", `morning-report-run-clean-part-${index + 1}.wav`]);
  });
  const join_ = calls.at(-1)?.args ?? [];
  assert.ok(join_.some((arg) => arg.endsWith(`concat=n=${script.length}:v=0:a=1[out]`)));
  assert.deepEqual(join_.slice(-7), ["-ar", "16000", "-ac", "1", "-f", "wav", "morning-report-run-clean-voice-partial.wav"]);
  assert.deepEqual(readdirSync(folder).sort(), ["morning-report-run-clean-voice.txt", "morning-report-run-clean.wav"], "line and partial files are removed");
  const written = readFileSync(join(folder, "morning-report-run-clean-voice.txt"), "utf8").split("\n");
  assert.equal(written[0], "Reporter: Good morning. This is the Ewoibuilds Night Crew with your handover.");
  assert.equal(written.at(-2), "Voices made offline by flite.", "the transcript's last line names the engine");
});

test("a call that times out, a failed call or a missing filter skips the note and leaves no partial file", async (t) => {
  const script = voiceScript(reportFacts(cleanNight(), "UTC"));
  const cases: [string, (call: Call, index: number) => RunOutcome, string][] = [
    ["timeout", (_call, index) => (index === 2 ? { ok: false, timedOut: true } : { ok: true, timedOut: false, code: 0 }), "the ffmpeg call for line 2 ran out of time"],
    ["failure", (_call, index) => (index === script.length + 1 ? { ok: false, timedOut: false, code: 1 } : { ok: true, timedOut: false, code: 0 }), "the ffmpeg call that joins the lines failed with exit code 1"],
    ["no filter", () => ({ ok: false, timedOut: false, code: 1 }), "ffmpeg has no flite filter"],
  ];
  for (const [name, answer, reason] of cases) {
    const folder = tempFolder(t, `voice-${name.replace(" ", "-")}`);
    const { run } = fakeRunner(answer);
    assert.deepEqual(await writeVoiceNote(folder, script, { run, ffmpeg: FFMPEG, problemWith: always, base: "morning-report-x" }), { result: "skipped", reason }, name);
    assert.deepEqual(readdirSync(folder), ["morning-report-x-voice.txt"], name);
  }
});

test("a missing ffmpeg gives one report.voice skipped line, and the report is still written", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const { run, calls } = fakeRunner();
  assert.equal(await night.run({ voice: { run, ffmpeg: "/nowhere/ffmpeg" } }), "window_closed");
  assert.equal(calls.length, 0, "nothing is run");
  const events = readEvents(night.folders.runs);
  const voice = events.filter(({ event }) => event === "report.voice");
  assert.deepEqual(voice.map(({ result, data }) => [result, data?.["reason"]]), [["skipped", "ffmpeg is missing"]]);
  const runId = events[0]?.run_id ?? "";
  const files = reportFiles(events, runId);
  for (const file of [files.markdown, files.html, files.comic]) assert.ok(existsSync(join(night.folders.runs, file)), file);
  assert.ok(!existsSync(join(night.folders.runs, files.wav)));
});

test("a written note is played on the night page, with a download link and the transcript, and Slack names it", async (t) => {
  const lines = cleanNight();
  const runs = runsFolderWith(lines, "voice-page-");
  t.after(() => rmSync(runs, { recursive: true, force: true }));
  const mask = createMask();
  writeMorningReport({ runsFolder: runs, runId: "run-clean", mask, timeZone: "UTC", warn: () => undefined });
  const files = reportFiles(lines, "run-clean");
  assert.ok(!readFileSync(join(runs, files.html), "utf8").includes("<audio"), "no player before the note exists");
  const { run } = fakeRunner();
  const noted: VoiceResult[] = [];
  const result = await makeVoiceNote({ runsFolder: runs, runId: "run-clean", mask }, { run, ffmpeg: FFMPEG, problemWith: always }, (outcome) => noted.push(outcome));
  assert.deepEqual(noted, [result]);
  assert.deepEqual(result, { result: "written", wav: files.wav, transcript: files.transcript, engine: "flite" });
  const mode = (file: string): number => statSync(join(runs, file)).mode & 0o777;
  for (const file of [files.wav, files.transcript]) assert.equal(mode(file), mode(files.markdown), `${file} has the report files' mode`);
  assert.equal(mode(files.wav), 0o600);
  const page = readFileSync(join(runs, files.html), "utf8");
  assert.ok(page.includes('<audio controls preload="none" src="morning-report-run-clean.wav">'));
  assert.ok(page.includes('<a href="morning-report-run-clean.wav" rel="noopener noreferrer" download>Download the briefing</a>'));
  assert.ok(page.includes("<h3>The morning briefing</h3>") && page.includes("<summary>Read the briefing</summary>"));
  assert.ok(page.indexOf("<h3>The morning briefing</h3>") > page.indexOf('<figure class="strip"'), "the briefing sits under the strip");
  assert.ok(page.includes("<li>Reporter: Good morning. This is the Ewoibuilds Night Crew with your handover.</li>"));
  assert.ok(page.includes('</ul><p class="muted"><small>voices made offline by flite</small></p></details>'), "the engine is named only in the transcript's small print");
  assert.ok(!page.includes("<li>Voices made offline"), "the engine line is not a transcript line");
  assert.ok(page.includes("media-src 'self'"));
  const slack = reportContent(reportFacts(lines, "UTC"), "window_closed", files.markdown, files.wav);
  const last = JSON.stringify(slack.parts.at(-1));
  assert.ok(last.includes(`The morning briefing: runs/${files.wav}`), last);
  assert.ok(!/kokoro|flite/iu.test(last), "Slack does not name the engine");
});
