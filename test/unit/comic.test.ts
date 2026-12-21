import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildComic, comicFigure, comicPanels, MAX_PANELS, PANEL, panelText, wrapWords } from "../../src/report/comic.js";
import { buildDashboard } from "../../src/report/dashboard.js";
import { reportFacts, reportFiles, writeMorningReport, type ReportFacts } from "../../src/report/morning-report.js";
import { createMask } from "../../src/runlog/mask.js";
import { cleanNight, NightLog, restartNight, roughNight, S1481, signInNight } from "../support/night-logs.js";
import { runsFolderWith } from "../support/run-folder.js";

const facts = (lines: Parameters<typeof reportFacts>[0]): ReportFacts => reportFacts(lines, "UTC");
const kinds = (of: ReportFacts): string[] => comicPanels(of, { timeZone: "UTC" }).map(({ kind }) => kind);

/** A good night: two merges and a long pacing wait between them. */
function goodNight(runId = "run-good"): NightLog {
  const night = new NightLog(runId, "2026-12-15T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  night.add(1, "scout", "sonar.count", "160 open", { when: "before", open: 160, round: 1 });
  night.job(10, "A", S1481("arrow/a.py"), { kind: "merged", pr: 13 });
  night.add(40, "supervisor", "round.wait", "pacing", { until: night.at(80) });
  night.job(80, "B", S1481("arrow/b.py"), { kind: "merged", pr: 14 });
  night.add(470, "scout", "sonar.count", "158 open", { when: "after", open: 158 });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night;
}

/** Nothing merged: one job parked, which the Reviewer refused first when `refusals` is 1. */
function nothingNight(refusals = 1): NightLog {
  const night = new NightLog("run-nothing", "2026-12-16T21:00:00.000Z");
  night.add(0, "supervisor", "crew.start", "new run");
  night.add(1, "scout", "sonar.count", "40 open", { when: "before", open: 40, round: 1 });
  night.job(10, "P", { rule: "python:S3776", file: "arrow/parser.py" }, { kind: "parked", park: "review_undecided", refusals });
  night.add(480, "supervisor", "crew.stop", "window_closed");
  return night;
}

test("a good night: the start, the first merge, a quiet stretch and the end, in time order", () => {
  const panels = comicPanels(facts(goodNight().lines), { timeZone: "UTC" });
  assert.deepEqual(panels.map(({ kind }) => kind), ["start", "merge", "quiet", "end"]);
  const [start, merge, quiet, end] = panels;
  assert.match(start?.words ?? "", /^21:00\. 160 open issues/u);
  assert.match(merge?.words ?? "", /pull request 13\./u);
  assert.equal(merge?.note, "arrow/a.py");
  assert.equal(merge?.light, "green");
  assert.match(quiet?.words ?? "", /Nobody merges in a hurry\.$/u);
  assert.match(end?.words ?? "", /^05:00\. .*2 fixed|Fixed 2/u);
  assert.match(end?.words ?? "", /merged 2|2 merged/u);
  assert.match(end?.words ?? "", /\. Nothing needs you\. Go get coffee\.$/u);
});

/** The exit-code streak night, ended in time, with a critical line when `critical` is set. */
function streakNight(critical = false): ReportFacts {
  const night = signInNight();
  if (critical) night.add(100, "supervisor", "crew.incident", "unexpected error", { note: "boom" }, null, true);
  night.add(240, "supervisor", "crew.stop", "window_closed");
  return facts(night.lines);
}

test("the end panel says what the flags and the headline say: nothing, one serious flag, or a critical item first", () => {
  const endOf = (of: ReportFacts): string => comicPanels(of, { timeZone: "UTC" }).at(-1)?.words ?? "";
  const calm = facts(goodNight().lines);
  assert.match(calm.headline, /nothing needs you urgently\.$/u);
  assert.match(endOf(calm), /\. Nothing needs you\. Go get coffee\.$/u);

  const serious = streakNight();
  assert.match(serious.headline, /one thing to check: candidates failed in a row with the same exit code\.$/u);
  assert.match(endOf(serious), /\. One thing to check: candidates failed in a row with the same exit code\.$/u);

  const critical = streakNight(true);
  assert.equal(critical.charts.flags[0]?.level, "critical");
  assert.match(endOf(critical), /\. 2 things to check, first: The crew hit an unexpected error at 00:10 UTC\.$/u);
  assert.ok(!endOf(critical).includes("Go get coffee"));
});

test("an exit-code streak with no refusal, outage or restart is the worst moment, in the Fixer's words, from the facts", () => {
  const night = streakNight();
  assert.deepEqual(night.moments?.streaks, [{ time: "2026-12-18T22:42:00.000Z", count: 3, code: "1" }]);
  const panels = comicPanels(night, { timeZone: "UTC" });
  assert.deepEqual(panels.map(({ kind }) => kind), ["start", "streak", "merge", "end"]);
  const streak = panels[1];
  assert.equal(streak?.speaker, "fixer");
  assert.deepEqual(streak?.cast, ["fixer", "watchdog"]);
  assert.match(streak?.words ?? "", /^22:42\. (Three tries in a row came back with exit code 1|Three tries, exit code 1 every time|Exit code 1, 3 times in a row)\. We (did|do) not guess\.$/u);
  assert.ok(panelText(streak ?? panels[0]!).startsWith("A bad streak. Tirion, the Fixer: "));
  const phrasings = new Set(
    ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => {
      const lines = signInNight(3, `night-${id}`).add(240, "supervisor", "crew.stop", "window_closed").lines;
      return comicPanels(facts(lines), { timeZone: "UTC" })[1]?.words;
    }),
  );
  assert.ok(phrasings.size >= 2, [...phrasings].join("\n"));
  for (const words of phrasings) assert.match(words ?? "", /^22:42\. .*\b(1|3|Three)\b/u);
  assert.deepEqual(kinds(facts(roughNight())).slice(0, 2), ["start", "outage"], "an outage still comes before a streak");
});

test("an outage night shows the outage as its worst moment, before a refusal", () => {
  const panels = comicPanels(facts(roughNight()), { timeZone: "UTC" });
  assert.deepEqual(panels.map(({ kind }) => kind), ["start", "outage", "merge", "end"]);
  const outage = panels[1];
  assert.equal(outage?.speaker, "fixer");
  assert.match(outage?.words ?? "", /^23:10\b.*We wait, we do not guess\.$/u);
});

test("a restart night says when the lights went out and from which step the crew picked up", () => {
  const panels = comicPanels(facts(restartNight()), { timeZone: "UTC" });
  assert.deepEqual(panels.map(({ kind }) => kind), ["start", "restart", "merge", "end"]);
  const words = panels[1]?.words ?? "";
  for (const part of ["21:30", "21:41", "step 4 of 15"]) assert.ok(words.includes(part), `${part} in ${words}`);
  assert.equal(panels[1]?.speaker, "watchdog");
});

test("a nothing-merged night has the refusal, the shut gate and the end; without a refusal, the plan fills in", () => {
  const panels = comicPanels(facts(nothingNight().lines), { timeZone: "UTC" });
  assert.deepEqual(panels.map(({ kind }) => kind), ["start", "refusal", "nothing_merged", "end"]);
  const [, refusal, shut, end] = panels;
  const quiet = comicPanels(facts(nothingNight(0).lines), { timeZone: "UTC" });
  assert.deepEqual(quiet.map(({ kind }) => kind), ["start", "plan", "nothing_merged", "end"]);
  assert.match(quiet[1]?.words ?? "", /\b1 job\b/u);
  assert.equal(refusal?.speaker, "reviewer");
  assert.match(refusal?.words ?? "", /^21:24\. (No\. Try again\.|Not this one\. Try again\.|No\. Another candidate, please\.)$/u);
  assert.equal(refusal?.note, "arrow/parser.py");
  assert.equal(shut?.light, "red");
  assert.match(end?.words ?? "", /parked 1|1 parked/u);
  assert.ok(panelText(refusal ?? panels[0]!).startsWith("A refusal. Reviewer: "));
});

test("every night has 4 to 6 panels, starting with the start and ending with the end", () => {
  for (const lines of [cleanNight(), roughNight(), restartNight(), goodNight().lines, nothingNight().lines, []]) {
    const found = kinds(facts(lines));
    assert.ok(found.length >= 4 && found.length <= MAX_PANELS, found.join());
    assert.equal(found[0], "start");
    assert.equal(found.at(-1), "end");
  }
});

test("the same facts give the same SVG, and the run id picks the phrasing", () => {
  const night = facts(goodNight().lines);
  assert.equal(buildComic(night, { timeZone: "UTC" }), buildComic(night, { timeZone: "UTC" }));
  const starts = new Set(["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => comicPanels(facts(goodNight(`run-${id}`).lines), { timeZone: "UTC" })[0]?.words));
  assert.ok(starts.size >= 2, [...starts].join("\n"));
  for (const words of starts) assert.match(words ?? "", /^21:00\. 160 open issues/u, "every phrasing keeps the facts");
});

test("a crafted file name is escaped, and the SVG has no script, no link and no foreignObject", () => {
  const night = facts(goodNight().lines);
  const crafted: ReportFacts = { ...night, changes: night.changes.map((change) => ({ ...change, file: `<script>alert("x")</script>&<foreignObject>.py` })) };
  for (const svg of [buildComic(crafted, { timeZone: "UTC" }), comicFigure(crafted, { timeZone: "UTC" })]) {
    assert.ok(svg.includes("&lt;/script&gt;&amp;&lt;foreignObject&gt;.py"), svg);
    assert.ok(!/<script/iu.test(svg));
    assert.ok(!/<foreignObject/iu.test(svg));
    assert.ok(!/href/iu.test(svg), "no link of any kind");
    assert.ok(!/url\(|@import|<image|<use/iu.test(svg), "no external reference");
  }
  for (const lines of [cleanNight(), roughNight(), restartNight(), nothingNight().lines]) {
    const svg = buildComic(facts(lines), { timeZone: "UTC" });
    assert.ok(!/<script|foreignObject|href/iu.test(svg));
    const [, width, height] = /viewBox="0 0 (\d+) (\d+)"/u.exec(svg) ?? [];
    assert.ok(Number(width) <= 1200 && Number(height) <= PANEL.stripHeight, `${width} x ${height}`);
  }
});

test("a masked value never reaches the strip", () => {
  const night = facts(goodNight().lines);
  const secret: ReportFacts = { ...night, changes: night.changes.map((change) => ({ ...change, file: "arrow/tok-ghp_abcdefghijklmnopqrstuvwxyz0123456789.py" })) };
  const svg = buildComic(secret, { mask: createMask(["ghp_abcdefghijklmnopqrstuvwxyz0123456789"]) });
  assert.ok(!svg.includes("ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
});

test("long words are cut and long text is capped", () => {
  assert.deepEqual(wrapWords("a bb ccc", 4, 5), ["a bb", "ccc"]);
  assert.deepEqual(wrapWords("x".repeat(10), 4, 5), ["xxxx", "xxxx", "xx"]);
  assert.deepEqual(wrapWords("aa bb cc dd", 2, 2), ["aa", "b…"]);
});

test("the night page shows the strip as a storyboard in its Story section, with a text version, and the file is written", (t) => {
  const lines = goodNight().lines;
  const html = buildDashboard(facts(lines), { timeZone: "UTC", links: {}, mask: createMask(), markdownFile: "x.md" });
  const headline = html.indexOf('class="headline"');
  const story = html.indexOf('<section class="group" id="story">');
  const strip = html.indexOf('<figure class="strip"');
  assert.ok(headline > 0 && story > headline && strip > story && strip < html.indexOf('id="timeline"'));
  assert.ok(html.includes('<h3>Last night, in four frames</h3><figure class="strip"'));
  assert.ok(html.includes('<ol class="frames n4">'));
  assert.ok(html.includes("<summary>Read the frames</summary>"));
  assert.ok(!html.includes('class="cap"'), "no caption row under the frames: each frame holds its own title");
  assert.equal([...html.matchAll(/<svg viewBox="0 0 190 340" role="img" aria-label="/gu)].length, 4);
  assert.ok(!html.includes("<img"));
  const runs = runsFolderWith(lines, "comic-");
  t.after(() => rmSync(runs, { recursive: true, force: true }));
  writeMorningReport({ runsFolder: runs, runId: "run-good", mask: createMask(), timeZone: "UTC", warn: () => undefined });
  const { comic } = reportFiles(lines, "run-good");
  assert.equal(comic, "2026-12-15/comic-run-good.svg");
  assert.ok(existsSync(join(runs, comic)));
  assert.equal(readFileSync(join(runs, comic), "utf8"), buildComic(facts(lines), { timeZone: "UTC", mask: createMask() }));
  assert.ok(readFileSync(join(runs, "index.html"), "utf8").includes('<figure class="strip"'), "the crew dashboard shows the latest strip");
});

test("the strip is in the brand: graphite frames, cream words, a lime name tag per role and nothing else in lime", () => {
  // The brand's five colours, the characters' cream and slate tints, and the gate lamp's calm status tones.
  const allowed = new Set(["#0B0F19", "#1F2937", "#F8FAF4", "#C6FF00", "#94A3B8", "#64748B", "#C9CBBE", "#A8AB9C", "#7F8DA3", "#B7BAAA", "#8A8D7E", "#6CC59A", "#E2B866", "#E07070"]);
  for (const lines of [goodNight().lines, nothingNight().lines, cleanNight(), roughNight(), restartNight(), signInNight().lines]) {
    const svg = buildComic(facts(lines), { timeZone: "UTC" });
    for (const [colour] of svg.matchAll(/#[0-9A-Fa-f]{3,8}\b/gu)) assert.ok(allowed.has(colour.toUpperCase()), `${colour} is outside the palette`);
    assert.ok(!/#ffffff|#fff8ea|white/iu.test(svg), "no paper-white frames or bubbles");
    const frames = [...svg.matchAll(/<rect x="0" y="0" width="190" height="340" rx="16" fill="#1F2937"\/>/gu)].length;
    assert.equal(frames, comicPanels(facts(lines), { timeZone: "UTC" }).length, "every frame on graphite");
    const tags = [...svg.matchAll(/<text class="tag"[^>]*fill="#C6FF00">([^<]+)<\/text>/gu)].map(([, name]) => name);
    assert.ok(tags.length >= frames, tags.join(" "));
    assert.equal(svg.split("#C6FF00").length - 1, tags.length, "lime only for the name tags");
    assert.match(svg, /font-family="'Inter', system-ui, sans-serif"/u);
    assert.match(svg, /<text class="title"[^>]*font-family="'Space Grotesk', 'Inter', system-ui, sans-serif" fill="#F8FAF4">/u);
  }
});
