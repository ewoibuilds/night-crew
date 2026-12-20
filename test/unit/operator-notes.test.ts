import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildDashboard } from "../../src/report/dashboard.js";
import { buildReport, reportFacts } from "../../src/report/morning-report.js";
import { EMPTY_NOTE, filterOperatorNote, MAX_NOTE_CHARS, NOTES_HEADING, operatorNoteOption, operatorNotesFile, readOperatorNote } from "../../src/report/operator-notes.js";
import { createMask } from "../../src/runlog/mask.js";
import { cleanNight } from "../support/night-logs.js";

test("a note keeps letters, digits and basic punctuation, loses links and markup, and is at most 600 characters", () => {
  assert.equal(filterOperatorNote("Restarted the host at 02:10, sorry!\nThe fork's CI was down (GitHub)."), "Restarted the host at 02:10, sorry! The fork's CI was down (GitHub).");
  assert.equal(filterOperatorNote("See [the log](https://evil.example/x?a=1) and www.evil.example/y or mailto:a@b.c now"), "See the log and or now");
  assert.equal(filterOperatorNote("<script>alert(1)</script> **bold** # head `code` @someone javascript:alert(1)"), "scriptalert(1)script bold head code someone");
  assert.equal(filterOperatorNote("Café 3 ü"), "Café 3 ü", "letters of any language stay");
  const long = filterOperatorNote("word ".repeat(400));
  assert.ok([...long].length <= MAX_NOTE_CHARS, `${[...long].length} characters`);
  assert.ok(long.startsWith("word word"));
});

test("the note is read from runs/<date>/operator-notes.md beside the report, and a missing file means no note", (t) => {
  const runs = mkdtempSync(join(tmpdir(), "notes-"));
  t.after(() => rmSync(runs, { recursive: true, force: true }));
  const lines = cleanNight();
  assert.equal(operatorNotesFile(lines), "2026-12-15/operator-notes.md");
  assert.equal(readOperatorNote(runs, lines), undefined);
  assert.deepEqual(operatorNoteOption(runs, lines), {});
  mkdirSync(join(runs, "2026-12-15"));
  writeFileSync(join(runs, "2026-12-15", "operator-notes.md"), "# Night of 15 Dec\nPulled the network cable at 23:00 for a drill. https://x.example\n");
  assert.equal(readOperatorNote(runs, lines), "Night of 15 Dec Pulled the network cable at 23:00 for a drill.");
  writeFileSync(join(runs, "2026-12-15", "operator-notes.md"), "https://only.a.link/\n");
  assert.equal(readOperatorNote(runs, lines), EMPTY_NOTE, "a note that exists still counts when nothing in it passes");
});

test("a night with a note shows it under Notes from the team and is never called uninterrupted or untouched", () => {
  const note = "Pulled the network cable at 23:00 for a drill.";
  const plain = buildReport(cleanNight(), "UTC");
  assert.match(plain, /No interruptions\./u, "without a note the clean night reads as before");
  assert.ok(!plain.includes(NOTES_HEADING));
  assert.equal(reportFacts(cleanNight(), "UTC").operatorNote, false);

  const report = buildReport(cleanNight(), "UTC", { operatorNote: note });
  assert.match(report, /## 2\. Notes from the team\n\nPulled the network cable at 23:00 for a drill\.\n/u);
  assert.doesNotMatch(report, /No interruptions|untouched/iu);
  assert.match(report, /The log shows no restart or repair; the team left a note about this night, under Notes from the team\./u);

  const facts = reportFacts(cleanNight(), "UTC", { operatorNote: note });
  assert.equal(facts.operatorNote, true, "the run summary records that a note exists");
  assert.equal(facts.notes, note);
  assert.deepEqual(facts.sections.find(({ id }) => id === "notes")?.lines, [note]);
  assert.ok(!JSON.stringify(facts.sections).match(/No interruptions|untouched/iu));

  const page = buildDashboard(reportFacts(cleanNight(), "UTC", { operatorNote: "Fish & chips" }), { timeZone: "UTC", links: {}, mask: createMask(), markdownFile: "x.md" });
  assert.match(page, /<h3>Notes from the team<\/h3><div class="card"><p>Fish &amp; chips<\/p><\/div>/u);
  assert.doesNotMatch(page, /No interruptions|untouched/iu);
});
